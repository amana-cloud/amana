//! The DNS records a mail domain needs, from the zone file the mail server writes for it, and
//! whether each one is published: asked of the system's resolver (resolv.conf) over UDP, not of a
//! third-party checking service. That resolver, and those it forwards to, still see the names.

use std::net::{SocketAddr, UdpSocket};
use std::time::Duration;

use hickory_proto::op::{Edns, Message, Query, ResponseCode};
use hickory_proto::rr::{Name, RData, RecordType};

use crate::http::Result;

/// One record to publish, as the zone file has it.
#[derive(Debug, Clone, PartialEq)]
pub struct DnsRecord {
    /// Fully qualified, without the final dot.
    pub name: String,
    /// MX, TXT, CNAME or SRV.
    pub kind: String,
    /// As it goes in the zone: a TXT record's text unquoted and joined.
    pub value: String,
}

impl DnsRecord {
    /// The records mail needs to be delivered and trusted; the others make clients' setup easier.
    pub fn essential(&self) -> bool {
        match self.kind.as_str() {
            "MX" => true,
            "TXT" => ["v=spf1", "v=DKIM1", "v=DMARC1"].iter().any(|tag| self.value.starts_with(tag)),
            _ => false,
        }
    }
}

/// Whether a record is out there as it should be.
#[derive(Debug, Clone, PartialEq)]
pub enum Published {
    Yes,
    /// A record of the same kind is there, with another value: what was found.
    Different(Vec<String>),
    No,
}

/// Reads the records of a zone file: one per line, or spread over lines in parentheses.
pub fn parse_zone(zone: &str) -> Vec<DnsRecord> {
    let mut records = Vec::new();
    let mut pending = String::new();
    for line in zone.lines() {
        let line = without_comment(line);
        if line.trim().is_empty() {
            continue;
        }
        pending.push(' ');
        pending.push_str(line.trim());
        if pending.matches('(').count() > pending.matches(')').count() {
            continue;
        }
        if let Some(record) = parse_line(&pending.replace(['(', ')'], " ")) {
            records.push(record);
        }
        pending.clear();
    }
    records
}

/// A zone line up to its comment: a `;` outside quoted text.
fn without_comment(line: &str) -> &str {
    let mut quoted = false;
    for (i, c) in line.char_indices() {
        match c {
            '"' => quoted = !quoted,
            ';' if !quoted => return line[..i].trim_end(),
            _ => {}
        }
    }
    line.trim_end()
}

fn parse_line(line: &str) -> Option<DnsRecord> {
    let mut words = line.split_whitespace();
    let name = words.next()?.trim_end_matches('.').to_lowercase();
    let mut kind = words.next()?;
    if kind.eq_ignore_ascii_case("IN") {
        kind = words.next()?;
    }
    let rest: Vec<&str> = words.collect();
    let value = if kind.eq_ignore_ascii_case("TXT") { quoted(&rest.join(" ")) } else { rest.join(" ") };
    Some(DnsRecord { name, kind: kind.to_uppercase(), value })
}

/// The quoted strings of a TXT record, joined as one text.
fn quoted(text: &str) -> String {
    text.split('"').skip(1).step_by(2).collect()
}

/// How a published value compares with the expected one, kind by kind.
pub fn compare(record: &DnsRecord, found: &[String]) -> Published {
    if record.kind == "TXT" {
        // Only the records of the same family (SPF, DKIM, DMARC…) count; a DKIM key is its type and
        // its p= part.
        let tag = |text: &str| text.split([';', ' ']).next().unwrap_or_default().to_owned();
        let same: Vec<&String> = found.iter().filter(|text| tag(text) == tag(&record.value)).collect();
        let normal = |text: &str| {
            if tag(text) == "v=DKIM1" { dkim_key(text) } else { text.split_whitespace().collect::<Vec<_>>().join(" ") }
        };
        // A domain with two SPF records has none that counts (RFC 7208 §4.5: a permanent error):
        // the right one alongside another is not published yet.
        if tag(&record.value) == "v=spf1" && same.len() > 1 {
            return Published::Different(same.into_iter().cloned().collect());
        }
        if same.iter().any(|text| normal(text) == normal(&record.value)) {
            return Published::Yes;
        }
        return if same.is_empty() { Published::No } else { Published::Different(same.into_iter().cloned().collect()) };
    }
    let normal =
        |value: &str| value.split_whitespace().map(|w| w.trim_end_matches('.').to_lowercase()).collect::<Vec<_>>();
    if found.iter().any(|value| normal(value) == normal(&record.value)) {
        Published::Yes
    } else if found.is_empty() {
        Published::No
    } else {
        Published::Different(found.to_vec())
    }
}

/// A DKIM record's key, as `k=type; p=data`: the same data read as another type of key is not the
/// same key. The type is rsa when not given (RFC 6376 §3.6.1).
fn dkim_key(text: &str) -> String {
    let tag = |name: &str| {
        text.split(';')
            .filter_map(|part| part.split_once('='))
            .find(|(key, _)| key.trim() == name)
            .map(|(_, value)| value.chars().filter(|c| !c.is_whitespace()).collect::<String>())
    };
    let kind = tag("k").unwrap_or_else(|| "rsa".into()).to_lowercase();
    format!("k={kind}; p={}", tag("p").unwrap_or_default())
}

/// Looks records up by name and kind.
pub trait Resolver: Send {
    /// The values found, as a zone writes them; none when there are none, the name included.
    fn lookup(&mut self, name: &str, kind: &str) -> Result<Vec<String>>;
}

/// The system's resolver, from /etc/resolv.conf.
pub struct SystemResolver {
    server: SocketAddr,
}

impl SystemResolver {
    pub fn new() -> Self {
        let configured = std::fs::read_to_string("/etc/resolv.conf").ok().and_then(|conf| {
            conf.lines()
                .filter_map(|line| line.trim().strip_prefix("nameserver"))
                .find_map(|address| address.trim().parse::<std::net::IpAddr>().ok())
        });
        let ip = configured.unwrap_or(std::net::IpAddr::from([127, 0, 0, 1]));
        Self { server: SocketAddr::new(ip, 53) }
    }
}

impl Resolver for SystemResolver {
    fn lookup(&mut self, name: &str, kind: &str) -> Result<Vec<String>> {
        let record_type = match kind {
            "MX" => RecordType::MX,
            "TXT" => RecordType::TXT,
            "CNAME" => RecordType::CNAME,
            "SRV" => RecordType::SRV,
            other => return Err(format!("DNS: no lookup for {other} records").into()),
        };
        let mut query = Message::query();
        query.metadata.recursion_desired = true;
        query.add_query(Query::query(Name::from_ascii(format!("{name}."))?, record_type));
        // Room for a 2048-bit DKIM key, beyond the 512 bytes of plain DNS.
        let mut edns = Edns::new();
        edns.set_max_payload(1232);
        query.edns = Some(edns);
        let socket = UdpSocket::bind(if self.server.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" })?;
        socket.set_read_timeout(Some(Duration::from_secs(3)))?;
        socket.send_to(&query.to_vec()?, self.server)?;
        let mut buffer = [0u8; 4096];
        let reply = loop {
            let (size, from) = socket.recv_from(&mut buffer).map_err(|e| format!("DNS {}: {e}", self.server))?;
            let reply = Message::from_vec(&buffer[..size])?;
            if from == self.server && reply.metadata.id == query.metadata.id {
                break reply;
            }
        };
        values(&reply)
    }
}

/// The values a reply gives, as a zone writes them. A reply that is cut short or a failure of the
/// resolver says nothing about what is published: an error, never "missing".
fn values(reply: &Message) -> Result<Vec<String>> {
    if reply.metadata.truncation {
        return Err("DNS: the answer was cut short".into());
    }
    match reply.metadata.response_code {
        ResponseCode::NoError => {}
        // The name does not exist: no record of any kind.
        ResponseCode::NXDomain => return Ok(Vec::new()),
        code => return Err(format!("DNS: {code}").into()),
    }
    Ok(reply
        .answers
        .iter()
        .filter_map(|answer| match &answer.data {
            RData::MX(mx) => Some(format!("{} {}", mx.preference, mx.exchange)),
            RData::TXT(txt) => Some(txt.txt_data.iter().map(|part| String::from_utf8_lossy(part)).collect::<String>()),
            RData::CNAME(cname) => Some(cname.0.to_string()),
            RData::SRV(srv) => Some(format!("{} {} {} {}", srv.priority, srv.weight, srv.port, srv.target)),
            _ => None,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ZONE: &str = "v1-rsa-20261126._domainkey.amana.test. IN TXT (\n    \"v=DKIM1; k=rsa; h=sha256; p=MIIB\"\n    \"AQAB\"\n)\namana.test. IN TXT \"v=spf1 mx -all\"\namana.test. IN MX 10 mail.amana.test.\n_dmarc.amana.test. IN TXT \"v=DMARC1; p=reject; rua=mailto:postmaster@amana.test\"\n_jmap._tcp.amana.test. IN SRV 0 1 443 mail.amana.test.\nautoconfig.amana.test. IN CNAME mail.amana.test.\n";

    fn record(name: &str, kind: &str, value: &str) -> DnsRecord {
        DnsRecord { name: name.into(), kind: kind.into(), value: value.into() }
    }

    #[test]
    fn reads_every_record_of_the_zone_long_ones_included() {
        let records = parse_zone(ZONE);
        assert_eq!(records.len(), 6);
        assert_eq!(
            records[0],
            record("v1-rsa-20261126._domainkey.amana.test", "TXT", "v=DKIM1; k=rsa; h=sha256; p=MIIBAQAB")
        );
        assert_eq!(records[2], record("amana.test", "MX", "10 mail.amana.test."));
        assert_eq!(records[4], record("_jmap._tcp.amana.test", "SRV", "0 1 443 mail.amana.test."));
        let essential: Vec<bool> = records.iter().map(DnsRecord::essential).collect();
        assert_eq!(essential, [true, true, true, true, false, false]);
    }

    #[test]
    fn a_record_is_published_when_its_value_is_there() {
        let mx = record("amana.test", "MX", "10 mail.amana.test.");
        assert_eq!(compare(&mx, &["10 MAIL.amana.test".into()]), Published::Yes);
        assert_eq!(compare(&mx, &["10 other.example.".into()]), Published::Different(vec!["10 other.example.".into()]));
        assert_eq!(compare(&mx, &[]), Published::No);
    }

    #[test]
    fn txt_records_compare_within_their_family() {
        let spf = record("amana.test", "TXT", "v=spf1 mx -all");
        let other = "google-site-verification=abc".to_owned();
        assert_eq!(compare(&spf, &[other.clone(), "v=spf1  mx -all".into()]), Published::Yes);
        assert_eq!(compare(&spf, std::slice::from_ref(&other)), Published::No);
        assert_eq!(compare(&spf, &["v=spf1 -all".into()]), Published::Different(vec!["v=spf1 -all".into()]));
        let twice = vec!["v=spf1 mx -all".to_owned(), "v=spf1 include:mail.example -all".to_owned()];
        assert_eq!(compare(&spf, &twice), Published::Different(twice.clone()));
        // A DKIM key is the same key whatever the other tags say.
        let dkim = record("s._domainkey.amana.test", "TXT", "v=DKIM1; k=rsa; h=sha256; p=MIIBAQAB");
        assert_eq!(compare(&dkim, &["v=DKIM1; k=rsa; p=MIIBAQAB".into()]), Published::Yes);
        assert_eq!(compare(&dkim, &["v=DKIM1; p=MIIBAQAB".into()]), Published::Yes);
        let ed25519 = "v=DKIM1; k=ed25519; p=MIIBAQAB".to_owned();
        assert_eq!(compare(&dkim, std::slice::from_ref(&ed25519)), Published::Different(vec![ed25519]));
    }

    #[test]
    fn a_failed_or_truncated_answer_is_not_taken_for_a_missing_record() {
        use hickory_proto::op::OpCode;
        use hickory_proto::rr::Record;
        use hickory_proto::rr::rdata::TXT;

        let mut reply = Message::response(1, OpCode::Query);
        let name = Name::from_ascii("amana.test.").unwrap();
        reply.add_answer(Record::from_rdata(
            name,
            300,
            RData::TXT(TXT::try_new(["v=spf1 mx -all".as_bytes()].into_iter()).unwrap()),
        ));
        assert_eq!(values(&reply).unwrap(), ["v=spf1 mx -all"]);

        reply.metadata.truncation = true;
        assert!(values(&reply).is_err());
        assert!(values(&Message::error_msg(1, OpCode::Query, ResponseCode::ServFail)).is_err());
        assert!(values(&Message::error_msg(1, OpCode::Query, ResponseCode::Refused)).is_err());
        // A name that does not exist has no records.
        assert_eq!(
            values(&Message::error_msg(1, OpCode::Query, ResponseCode::NXDomain)).unwrap(),
            Vec::<String>::new()
        );
    }
}
