# cdn-check

Bun CLI for checking whether CDN edge nodes can request an origin successfully.

## Usage

```bash
bun install
bun run check https://example.com/path
```

Options:

```bash
bun run check <url> [--ip 1.2.3.4] [--no-resolve] [--method GET|HEAD] [--timeout 8000] [--concurrency 8] [--status 200-499] [--ipv4] [--ipv6]
```

The script resolves the hostname to CDN IPs, merges any manually specified `--ip` values, then requests the original URL once per IP while forcing DNS lookup to that IP. This preserves the original `Host` header and HTTPS SNI.

Use `--no-resolve` when you only want to check manually specified IPs.

Examples:

```bash
bun run check https://www.example.com/
bun run check https://www.example.com/health --method GET --status 200-399
bun run check https://www.example.com/ --ipv4 --timeout 5000
bun run check https://www.example.com/ --ip 1.2.3.4 --ip 5.6.7.8 --no-resolve
bun run check https://www.example.com/ --ip 1.2.3.4,5.6.7.8 --no-resolve
```
