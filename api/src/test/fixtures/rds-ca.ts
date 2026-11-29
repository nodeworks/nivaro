// A throwaway self-signed certificate standing in for AWS's RDS certificate bundle in the Hub
// tests (HUB_RDS_CA). Never a real CA; its key was thrown away when it was made.
export const TEST_RDS_CA = `-----BEGIN CERTIFICATE-----
MIIBajCCARCgAwIBAgIUfFn755E7cT8Z66UvZ+y2hIxxZPgwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQVGVzdCBSRFMgUm9vdCBDQTAeFw0yNjExMjkyMjE5MzVaFw0z
NjExMjYyMjE5MzVaMBsxGTAXBgNVBAMMEFRlc3QgUkRTIFJvb3QgQ0EwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAASvbT4jl29YsK/y3uPdZvlIH6b7bt1Il8iwyUCm
bDcJ3sU39ZIJnmRNTkTtHdrEw1GnGq+bG/kiNTjzMBpczsbTozIwMDAdBgNVHQ4E
FgQUgftu6MfkuhfdE++XI3jXjYYidTMwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjO
PQQDAgNIADBFAiEAsaHZaMo9zRlKlgnfGZIT/uPQL74PVOqHosJ/3Bfv1RICIBmY
1aepRcqhg7m402VDRbj7KohpjWaN5B7+yg9WKdc9
-----END CERTIFICATE-----`
