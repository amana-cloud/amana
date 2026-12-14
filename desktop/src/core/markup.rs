//! The formatting a Timu message carries, as people type it and as the web
//! client reads it (`client/src/timu/markup.ts`): **bold**, *italic* or
//! _italic_, ~~struck~~, `code`, ``` blocks of code ```, > quotes, and lists
//! started with "- " or "1. ". Web and email addresses become links, and
//! :name: the organization's own emojis. Nothing else is markup: the text is
//! never taken for HTML.

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Inline {
    Text(String),
    Bold(Vec<Inline>),
    Italic(Vec<Inline>),
    Strike(Vec<Inline>),
    Code(String),
    Link {
        text: String,
        href: String,
    },
    /// One of the organization's own emojis, by its name.
    Custom(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Block {
    /// Lines of text, kept as they were broken.
    Paragraph(Vec<Vec<Inline>>),
    Code(String),
    Quote(Vec<Block>),
    List {
        ordered: bool,
        start: u32,
        items: Vec<Vec<Inline>>,
    },
}

/// What follows a fence of ``` opening the line, spaces before it allowed.
fn fence(line: &str) -> Option<&str> {
    line.trim_start().strip_prefix("```")
}

/// What follows a > opening the line, and one space after it.
fn quote(line: &str) -> Option<&str> {
    let rest = line.trim_start().strip_prefix('>')?;
    Some(rest.strip_prefix(char::is_whitespace).unwrap_or(rest))
}

/// What follows spaces after the mark opening the line.
fn after_spaces(rest: &str) -> Option<&str> {
    rest.starts_with(char::is_whitespace).then(|| rest.trim_start())
}

/// An item of a list of bullets: "- ", "* " or "• ".
fn bullet(line: &str) -> Option<&str> {
    let rest = line.trim_start();
    let rest = rest.strip_prefix(['-', '*', '•'])?;
    after_spaces(rest)
}

/// An item of a numbered list: "1. " or "1) ", and its number.
fn numbered(line: &str) -> Option<(u32, &str)> {
    let rest = line.trim_start();
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    if !(1..=9).contains(&digits) {
        return None;
    }
    let number = rest[..digits].parse().ok()?;
    let rest = rest[digits..].strip_prefix(['.', ')'])?;
    Some((number, after_spaces(rest)?))
}

/// A message's text, as blocks.
pub fn parse(body: &str) -> Vec<Block> {
    let body = body.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = body.split('\n').collect();
    let mut blocks = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(first) = fence(line) {
            // Up to the closing fence, or the end of the message when there is none.
            let mut code: Vec<&str> = if first.trim().is_empty() { vec![] } else { vec![first] };
            i += 1;
            while i < lines.len() && fence(lines[i]).is_none() {
                code.push(lines[i]);
                i += 1;
            }
            i += 1;
            blocks.push(Block::Code(code.join("\n")));
            continue;
        }
        if quote(line).is_some() {
            let mut quoted = Vec::new();
            while let Some(rest) = lines.get(i).and_then(|line| quote(line)) {
                quoted.push(rest);
                i += 1;
            }
            blocks.push(Block::Quote(parse(&quoted.join("\n"))));
            continue;
        }
        let first_number = numbered(line);
        if bullet(line).is_some() || first_number.is_some() {
            let ordered = bullet(line).is_none();
            let mut items = Vec::new();
            while i < lines.len() {
                let item = if ordered { numbered(lines[i]).map(|(_, rest)| rest) } else { bullet(lines[i]) };
                let Some(item) = item else { break };
                items.push(inline(item));
                i += 1;
            }
            let start = if ordered { first_number.map_or(1, |(number, _)| number) } else { 1 };
            blocks.push(Block::List { ordered, start, items });
            continue;
        }
        if line.trim().is_empty() {
            i += 1;
            continue;
        }
        let mut paragraph = Vec::new();
        while let Some(&line) = lines.get(i) {
            let other = line.trim().is_empty()
                || fence(line).is_some()
                || quote(line).is_some()
                || bullet(line).is_some()
                || numbered(line).is_some();
            if other {
                break;
            }
            paragraph.push(inline(line));
            i += 1;
        }
        blocks.push(Block::Paragraph(paragraph));
    }
    blocks
}

/// One line's text: code first (nothing inside it is markup), then links,
/// then emphasis.
pub fn inline(text: &str) -> Vec<Inline> {
    let mut out = Vec::new();
    let mut last = 0;
    let mut from = 0;
    while let Some(open) = text[from..].find('`').map(|at| from + at) {
        let inside = &text[open + 1..];
        match inside.find('`') {
            Some(length) if length > 0 && !inside[..length].contains('\n') => {
                out.extend(links(&text[last..open]));
                out.push(Inline::Code(inside[..length].to_owned()));
                last = open + 1 + length + 1;
                from = last;
            }
            _ => from = open + 1,
        }
    }
    out.extend(links(&text[last..]));
    out
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Where a web address starts at `at`, after no letter of a word: with its
/// scheme or www.; how long it is.
fn web_address(text: &str, at: usize) -> Option<usize> {
    if text[..at].chars().next_back().is_some_and(is_word) {
        return None;
    }
    let rest = &text[at..];
    let lower = |prefix: &str| rest.get(..prefix.len()).is_some_and(|start| start.eq_ignore_ascii_case(prefix));
    let prefix = ["http://", "https://", "www."].into_iter().find(|prefix| lower(prefix))?.len();
    let length =
        rest[prefix..].find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"')).unwrap_or(rest.len() - prefix);
    (length > 0).then_some(prefix + length)
}

/// An email address starting at `at`, and its length.
fn email_address(text: &str, at: usize) -> Option<usize> {
    let rest = &text[at..];
    let local = rest.find(|c: char| !(is_word(c) || matches!(c, '.' | '+' | '-'))).unwrap_or(rest.len());
    if local == 0 || !rest[local..].starts_with('@') {
        return None;
    }
    let label = |s: &str| s.find(|c: char| !(is_word(c) || c == '-')).unwrap_or(s.len());
    let mut end = local + 1;
    let first = label(&rest[end..]);
    if first == 0 {
        return None;
    }
    end += first;
    let mut dots = 0;
    while rest[end..].starts_with('.') {
        let next = label(&rest[end + 1..]);
        if next == 0 {
            break;
        }
        end += 1 + next;
        dots += 1;
    }
    (dots > 0).then_some(end)
}

/// Punctuation that ends a sentence rather than the address before it.
fn trailing(c: char) -> bool {
    matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '"' | '»' | ')' | ']' | '*' | '_' | '~')
}

/// Addresses in plain text, as links: web addresses with their scheme or
/// www., and email addresses.
fn links(text: &str) -> Vec<Inline> {
    let mut out = Vec::new();
    let mut last = 0;
    let mut at = 0;
    while at < text.len() {
        let Some(length) = web_address(text, at).or_else(|| email_address(text, at)) else {
            at += text[at..].chars().next().map_or(1, char::len_utf8);
            continue;
        };
        let matched = &text[at..at + length];
        let kept = matched.trim_end_matches(trailing);
        let cut = &matched[kept.len()..];
        // A closing bracket stays when the address opened one.
        let found = if cut.starts_with(')') && matched.contains('(') { &matched[..kept.len() + 1] } else { kept };
        if !found.is_empty() {
            out.extend(emphasis(&text[last..at]));
            let lower = found.to_ascii_lowercase();
            let href = if lower.starts_with("http:") || lower.starts_with("https:") {
                found.to_owned()
            } else if found.contains('@') && !lower.starts_with("www.") {
                format!("mailto:{found}")
            } else {
                format!("https://{found}")
            };
            out.push(Inline::Link { text: found.to_owned(), href });
            last = at + found.len();
        }
        at += length;
    }
    out.extend(emphasis(&text[last..]));
    out
}

#[derive(Clone, Copy)]
enum Mark {
    Bold,
    Strike,
    Italic,
}

/// The first `mark` in `text`: where it starts, its text's span, and where
/// it ends.
type Found = (usize, usize, usize, usize);

/// A pair of `double` marks ("**", "~~") around text that neither starts
/// nor ends with a space.
fn double(text: &str, double: &str) -> Option<Found> {
    let mut from = 0;
    while let Some(open) = text[from..].find(double).map(|at| from + at) {
        let inner = open + double.len();
        if text[inner..].starts_with(|c: char| !c.is_whitespace()) {
            let mut search = inner + text[inner..].chars().next().map_or(1, char::len_utf8);
            while let Some(close) = text[search..].find(double).map(|at| search + at) {
                if text[..close].chars().next_back().is_some_and(|c| !c.is_whitespace()) {
                    return Some((open, inner, close, close + double.len()));
                }
                search = close + 1;
            }
        }
        from = open + 1;
    }
    None
}

/// A pair of single `mark`s ("*", "_") around text that neither starts nor
/// ends with a space or the mark, a word's own mark left out.
fn single(text: &str, mark: char) -> Option<Found> {
    let glued = |c: char| c.is_alphanumeric() || c == mark;
    let inside = |c: char| !c.is_whitespace() && c != mark;
    let mut from = 0;
    while let Some(open) = text[from..].find(mark).map(|at| from + at) {
        let inner = open + mark.len_utf8();
        let opens = !text[..open].chars().next_back().is_some_and(glued) && text[inner..].starts_with(inside);
        if opens {
            let mut search = inner + text[inner..].chars().next().map_or(1, char::len_utf8);
            while let Some(close) = text[search..].find(mark).map(|at| search + at) {
                let end = close + mark.len_utf8();
                let before = text[..close].chars().next_back().is_some_and(inside);
                let after = !text[end..].chars().next().is_some_and(glued);
                if before && after {
                    return Some((open, inner, close, end));
                }
                search = end;
            }
        }
        from = inner;
    }
    None
}

fn emphasis(text: &str) -> Vec<Inline> {
    if text.is_empty() {
        return vec![];
    }
    let candidates = [
        (Mark::Bold, double(text, "**")),
        (Mark::Strike, double(text, "~~")),
        (Mark::Italic, single(text, '*')),
        (Mark::Italic, single(text, '_')),
    ];
    let mut first: Option<(Mark, Found)> = None;
    for (mark, found) in candidates {
        if let Some(found) = found
            && first.is_none_or(|(_, earliest)| found.0 < earliest.0)
        {
            first = Some((mark, found));
        }
    }
    let Some((mark, (open, inner, close, end))) = first else { return customs(text) };
    let children = emphasis(&text[inner..close]);
    let mut out = customs(&text[..open]);
    out.push(match mark {
        Mark::Bold => Inline::Bold(children),
        Mark::Strike => Inline::Strike(children),
        Mark::Italic => Inline::Italic(children),
    });
    out.extend(emphasis(&text[end..]));
    out
}

/// The organization's own emojis in a text, named between colons, apart
/// from the words around (not 10:30:00).
fn customs(text: &str) -> Vec<Inline> {
    let glued = |c: char| c.is_alphanumeric() || c == ':';
    let name = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '+' | '-');
    let mut out = Vec::new();
    let mut last = 0;
    let mut from = 0;
    while let Some(open) = text[from..].find(':').map(|at| from + at) {
        let rest = &text[open + 1..];
        let length = rest.find(|c: char| !name(c)).unwrap_or(rest.len());
        let close = open + 1 + length;
        let found = (1..=32).contains(&length)
            && rest[length..].starts_with(':')
            && !text[..open].chars().next_back().is_some_and(glued)
            && !text[close + 1..].chars().next().is_some_and(glued);
        if found {
            if open > last {
                out.push(Inline::Text(text[last..open].to_owned()));
            }
            out.push(Inline::Custom(rest[..length].to_owned()));
            last = close + 1;
            from = last;
        } else {
            from = open + 1;
        }
    }
    if last < text.len() {
        out.push(Inline::Text(text[last..].to_owned()));
    }
    out
}

/// The text a message shows once its marks are read: for excerpts.
pub fn plain(body: &str) -> String {
    fn flat(items: &[Inline]) -> String {
        items
            .iter()
            .map(|item| match item {
                Inline::Text(text) | Inline::Code(text) | Inline::Link { text, .. } => text.clone(),
                Inline::Bold(children) | Inline::Italic(children) | Inline::Strike(children) => flat(children),
                Inline::Custom(name) => format!(":{name}:"),
            })
            .collect()
    }
    fn block(of: &Block) -> String {
        match of {
            Block::Paragraph(lines) => lines.iter().map(|line| flat(line)).collect::<Vec<_>>().join("\n"),
            Block::Code(text) => text.clone(),
            Block::Quote(blocks) => blocks.iter().map(block).collect::<Vec<_>>().join("\n"),
            Block::List { items, .. } => items.iter().map(|item| flat(item)).collect::<Vec<_>>().join("\n"),
        }
    }
    parse(body).iter().map(block).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::{Block, Inline, inline, parse, plain};

    fn text(s: &str) -> Inline {
        Inline::Text(s.into())
    }

    #[test]
    fn reads_bold_italic_struck_and_code() {
        assert_eq!(
            inline("un **gras** et *penché* ou _penché_, ~~barré~~ et `co*de*`"),
            [
                text("un "),
                Inline::Bold(vec![text("gras")]),
                text(" et "),
                Inline::Italic(vec![text("penché")]),
                text(" ou "),
                Inline::Italic(vec![text("penché")]),
                text(", "),
                Inline::Strike(vec![text("barré")]),
                text(" et "),
                Inline::Code("co*de*".into()),
            ]
        );
        assert_eq!(inline("**très _vite_**"), [Inline::Bold(vec![text("très "), Inline::Italic(vec![text("vite")])])]);
    }

    #[test]
    fn leaves_a_word_s_own_marks_and_loose_ones() {
        assert_eq!(inline("snake_case_name"), [text("snake_case_name")]);
        assert_eq!(inline("2 * 3 * 4"), [text("2 * 3 * 4")]);
        assert_eq!(inline("** pas gras **"), [text("** pas gras **")]);
        assert_eq!(inline("un ` seul"), [text("un ` seul")]);
    }

    #[test]
    fn links_addresses_without_the_punctuation_after_them() {
        assert_eq!(
            inline("Voir https://amana.cloud/doc. Ou www.exemple.fr, ou écris à camille@amana.test !"),
            [
                text("Voir "),
                Inline::Link { text: "https://amana.cloud/doc".into(), href: "https://amana.cloud/doc".into() },
                text(". Ou "),
                Inline::Link { text: "www.exemple.fr".into(), href: "https://www.exemple.fr".into() },
                text(", ou écris à "),
                Inline::Link { text: "camille@amana.test".into(), href: "mailto:camille@amana.test".into() },
                text(" !"),
            ]
        );
        assert_eq!(
            inline("(https://fr.wikipedia.org/wiki/Rust_(langage))"),
            [
                text("("),
                Inline::Link {
                    text: "https://fr.wikipedia.org/wiki/Rust_(langage)".into(),
                    href: "https://fr.wikipedia.org/wiki/Rust_(langage)".into(),
                },
                text(")"),
            ]
        );
        assert_eq!(inline("@camille"), [text("@camille")], "a mention is no address");
    }

    #[test]
    fn reads_the_organization_s_emojis_apart_from_times() {
        assert_eq!(
            inline("bravo :party-parrot: à 10:30:00"),
            [text("bravo "), Inline::Custom("party-parrot".into()), text(" à 10:30:00")]
        );
    }

    #[test]
    fn reads_blocks_lists_quotes_and_code() {
        let body =
            "Le plan :\n- un\n- **deux**\n\n3. trois\n4) quatre\n> cité\n> encore\n```\nlet x = 1;\n```\nfin\net suite";
        assert_eq!(
            parse(body),
            [
                Block::Paragraph(vec![vec![text("Le plan :")]]),
                Block::List {
                    ordered: false,
                    start: 1,
                    items: vec![vec![text("un")], vec![Inline::Bold(vec![text("deux")])]]
                },
                Block::List { ordered: true, start: 3, items: vec![vec![text("trois")], vec![text("quatre")]] },
                Block::Quote(vec![Block::Paragraph(vec![vec![text("cité")], vec![text("encore")]])]),
                Block::Code("let x = 1;".into()),
                Block::Paragraph(vec![vec![text("fin")], vec![text("et suite")]]),
            ]
        );
        assert_eq!(parse("```rust\nfn main() {}"), [Block::Code("rust\nfn main() {}".into())], "an unclosed fence");
    }

    #[test]
    fn gives_the_text_without_its_marks() {
        assert_eq!(plain("**Vite** :tada:\n- `un`"), "Vite :tada:\nun");
    }
}
