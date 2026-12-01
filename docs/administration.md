# Administration

People with the `amana-admin` role open the administration from their account panel. Each change
goes through Amana's backend API to the identity provider or the mail server, then wakes the sync
service, so the mail server follows at once.

## People

- **Add a person**: a username, an optional first and last name, a first password. Their address is
  `username@` the main mail domain. A name already answered by a person, a group, a mailbox kept
  from before or another mailbox's alias is refused. The mail account is created at once.
- **Disable a person**: they can no longer sign in, and a token they already hold stops working on
  Amana's API and on the mail server. Their mailbox is kept. An administrator cannot disable
  themselves.
- **Set a temporary password**: the person sets a new one at their next sign-in.

## Groups and shared mailboxes

- **Add a group**: its name is its shared mailbox's address, so it must make a free one.
- **Add or remove members**: a member opens the group's mailbox from their sidebar.
- **Delete a group**: its members lose the shared mailbox at once. The mail server keeps the
  mailbox and its mail, and its address stays taken: a new group cannot reuse it.

## Mailboxes

- **Storage limit**: per person or group; none by default.
- **Other addresses (aliases)**: more addresses delivering to the same mailbox, on the main domain or
  any other domain added below.

## Domains

The main mail domain is set up with the stack. Other domains can be added, for aliases. For each
domain, the administration lists the DNS records it needs (MX, SPF, DKIM, DMARC and the like, as
the mail server writes them) and checks whether they are published, by asking the system's DNS
resolver. A domain is removed only once no address uses it.

## Delegation

A person, or an administrator for them, chooses colleagues who may open their mailbox, each until a
day or with no end. The delegates see every folder but the personal ones. The sync service shares
the folders on the mail server and takes the shares back once the day is past; a share it did not
plan is taken away. A mailbox kept after its owner is deleted from the identity provider is shared
with nobody.

Mail written from a delegated mailbox is written in the delegate's own mailbox, from their own
address.

## Departures

When a person leaves, an administrator plans their departure:

1. **At once**: the person is disabled; a successor, if chosen, gets their mailbox (personal folders
   excepted) until the deletion day; an automatic reply, if written, answers incoming mail.
2. **The day after the deletion day**: the sync service deletes the mailbox and the person.

Until then the departure can be cancelled: the person is enabled again, without successor or
automatic reply. An administrator cannot plan their own departure.
