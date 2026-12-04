# Proxmox discovery

Menara can read the VMs and containers of a Proxmox VE node or cluster, list
the ones that are not servers yet, and show the live state of the guest each
server runs on. Access is read-only by design.

## Create the API token

On the Proxmox node (shell or SSH as root), create a dedicated user with the
read-only `PVEAuditor` role and a token without privilege separation, so the
token has exactly the user's permissions:

```sh
pveum user add menara@pve
pveum acl modify / --users menara@pve --roles PVEAuditor
pveum user token add menara@pve menara --privsep 0
```

The last command prints the token secret once. The token id is
`menara@pve!menara`. In Menara open Admin → Proxmox → Add connection and enter
the API URL (`https://HOST:8006`, any node of a cluster), then the token id and
the secret. The secret is stored encrypted and never shown again.

Menara needs two privileges, `VM.Audit` (guests and their configuration) and
`Sys.Audit` (nodes). Both are included in `PVEAuditor`. The **Test** action on
a connection checks them on `/`, reports any that are missing, and lists the
nodes and the number of guests the token can see.

## Check the certificate fingerprint

Proxmox nodes usually present a self-signed certificate. Menara does not trust
a certificate authority for them: it pins the certificate's SHA-256
fingerprint, the same way it pins SSH host keys.

When you add a connection, Menara fetches the fingerprint and shows it before
anything else is sent. Compare it with the one in the Proxmox web interface
(Datacenter → node → System → Certificates, the `pve-ssl.pem` entry) and tick
the confirmation. If the certificate later changes, syncing stops with a
fingerprint error until an administrator compares the new fingerprint with the
node and chooses **Trust new certificate**.

## What Menara reads

Only `GET` requests, all covered by `PVEAuditor`:

- the guest list (`/cluster/resources?type=vm`): name, VMID, type, node,
  status, CPU, memory, disk and uptime;
- each guest's configuration (`.../config`) for its static addresses. A guest's
  config is read when the guest is new or renamed, and again every 15 minutes.

A sync runs every 60 seconds under a lock, so only one instance does it at a
time. **Sync now** on the admin page runs one immediately. Templates are never
listed or linked. A guest that disappears from Proxmox is kept, marked as
missing since when.

## Addresses of a guest

Menara has no exec rights on the guest, so it takes addresses from, in order:

1. **Config**: static IPv4 addresses in the guest's configuration (`ipconfig0`
   to `ipconfig9` for VMs, `net0` to `net9` for containers). DHCP is ignored.
2. **A guess from the name**: the last number in the guest name (1 to 254)
   placed in the /24 of the node's API address, when that address is an IPv4
   literal. Always labelled "guessed".
3. **Manual**: whatever you type in the adopt form.

## Linking servers to guests

A server and a guest are linked once, and the link drives the Proxmox card on
the server page.

- **Auto-link** happens only when exactly one guest has a config address equal
  to the server's address. A server whose host is a DNS name auto-links only
  on the addresses that name resolved to in the same sync run (DNS is resolved
  only during sync), and only guests of connections that synced successfully
  in that run can be linked. When a name no longer exists, its stored addresses
  are cleared; after a temporary DNS failure they are kept for suggestions and
  drift, but they never auto-link.
- A **guessed** match, an **ambiguous** match (several guests) or a guest that
  **moved** (same server, different guest) never links by itself. It becomes a
  suggestion on the server page, linked with one click. Servers → Discovered in
  Proxmox lists every suggestion with its count above the guests.
- **Hidden** guests never link. Hiding is instance-wide and reversible with
  "Show hidden".
- Menara never unlinks by itself. Unlink is an explicit action, and it does not
  touch Proxmox.
- When the guest's config address differs from the server's address, the card
  shows the drift with **Update address**. A host that is a DNS name is never
  replaced by an IP address.

## Adopting a guest

On Servers → Discovered in Proxmox (needs the server manage permission), press
**Adopt** on a guest. With more than one connection, the list can be filtered
to one connection. The server form opens prefilled with the name, the best
address and the connection's last used username. Saving creates the server
already linked to the guest.

To adopt without a password, build the VM from a cloud-init template that
already carries Menara's public key (copy it from the server form's key
instructions) in the default user's `authorized_keys`. Then choose **Key
already installed**: nothing secret is sent and nothing is stored. The other
choice types the account password once; Menara installs the key with it and
never keeps the password.

## Errors

| Code | Meaning | What to do |
| --- | --- | --- |
| `proxmoxCertificateChanged` | The node presents a different certificate than the one that was confirmed. Compare the fingerprints and trust the new certificate if the change is expected. | Compare the fingerprints with the node (see above), then choose **Trust new certificate**. |
| `proxmoxUnauthorized` | Proxmox rejected the API token. Check the token id and secret. | Check the token id and secret; edit the connection with a new secret if needed. |
| `proxmoxForbidden` | The API token lacks a privilege for this request. Give it the PVEAuditor role on /. | Run the `pveum acl modify` command above, then use **Test**. |
| `proxmoxUnreachable` | The Proxmox node could not be reached. Check the URL and the network. | Check the URL, the port (8006) and the network path from Menara. |
| `proxmoxBadResponse` | The Proxmox node answered with something unexpected. | Check that the URL is a Proxmox VE API and the version is supported. |
| `proxmoxInvalidUrl` | Enter the API URL as https://HOST:8006. | Use an `https://` URL. |
| `proxmoxInvalidToken` | Enter the API token as user@realm!name and its secret. | Use `menara@pve!menara` and the printed secret. |
| `proxmoxInvalidFingerprint` | Enter the certificate's SHA-256 fingerprint (64 hex digits). | Paste the full SHA-256 fingerprint. |
| `proxmoxConnectionNameTaken` | Another Proxmox connection already has this name. | Pick another name. |
| `proxmoxSyncFailed` | The last sync failed. Check the server log. | Read the Menara server log, fix the cause (often one of the errors above), then **Sync now**. |
| `proxmoxGuestNotFound` | Proxmox guest not found. | Refresh the list; the guest may have been removed. |
| `proxmoxServerNotFound` | Server not found. | Refresh the page; the server may have been deleted. |
| `proxmoxGuestAlreadyLinked` | Another server is already linked to this Proxmox guest. | Unlink the other server first. |
| `proxmoxGuestMissing` | Proxmox no longer reports this guest. | The guest was deleted or moved; link the server to another guest or unlink it. |
| `proxmoxNotLinked` | This server is not linked to a Proxmox guest. | Link it to a guest first. |
| `proxmoxAddressNotIp` | The server's host is a DNS name, which is never replaced with an IP address. Update the DNS record instead. | Fix the DNS record. |
| `proxmoxNoConfigAddress` | The guest's config needs exactly one static address to update from. | Set one static address in the guest's config, or change the host by hand. |

## Possible future source

Proxmox VE 9 adds the `VM.GuestAgent.Audit` privilege, which would let a
read-only token ask the QEMU guest agent for a VM's real network addresses.
Menara does not use it yet; if it does, it would be the first address source,
ahead of the config and the name guess.

## No write access, by design

Menara never changes anything in Proxmox: the token is `PVEAuditor`, the client
issues `GET` only, and there is no start, stop or delete. Deleting a connection
in Menara only removes Menara's copy; servers stay and lose their link.
