# Box release public keys

Production minisign public keys, one `<KEYID>.pub` each. `<KEYID>` is the 16
uppercase hexadecimal digits printed by minisign. The publish job verifies the
production signature against the public keys in this directory.

| Key ID | Role |
|---|---|
| `1024B964ACC21494` | Signs releases in the protected `box-release` environment |
| `FB2543262B44066C` | Spare that replaces the signing key if it leaks. Its private half is never stored on GitHub |

A Box trusts the keys installed on it, not this directory. The private keys are
not in this repository.
