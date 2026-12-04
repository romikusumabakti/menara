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

The **Test** action on a connection checks that the token has every privilege
Menara needs and lists what it can see.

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
  to the server's address. A server whose host is a DNS name is compared by the
  addresses that name resolved to at the last sync (DNS is resolved only
  during sync).
- A **guessed** match, an **ambiguous** match (several guests) or a guest that
  **moved** (same server, different guest) never links by itself. It becomes a
  suggestion on the server page, linked with one click.
- **Hidden** guests never link. Hiding is instance-wide and reversible with
  "Show hidden".
- Menara never unlinks by itself. Unlink is an explicit action, and it does not
  touch Proxmox.
- When the guest's config address differs from the server's address, the card
  shows the drift with **Update address**. A host that is a DNS name is never
  replaced by an IP address.

## Adopting a guest

On Servers → Discovered in Proxmox (needs the server manage permission), press
**Adopt** on a guest. The server form opens prefilled with the name, the best
address and the connection's last used username. Saving creates the server
already linked to the guest.

To adopt without a password, build the VM from a cloud-init template that
already carries Menara's public key (copy it from the server form's key
instructions) in the default user's `authorized_keys`. Then choose **Key
already installed**: nothing secret is sent and nothing is stored. The other
choice types the account password once; Menara installs the key with it and
never keeps the password.

## Possible future source

Proxmox VE 9 adds the `VM.GuestAgent.Audit` privilege, which would let a
read-only token ask the QEMU guest agent for a VM's real network addresses.
Menara does not use it yet; if it does, it would be the first address source,
ahead of the config and the name guess.

## No write access, by design

Menara never changes anything in Proxmox: the token is `PVEAuditor`, the client
issues `GET` only, and there is no start, stop or delete. Deleting a connection
in Menara only removes Menara's copy; servers stay and lose their link.
