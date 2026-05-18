import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";

type IpFamily = 4 | 6;

type TargetIp = {
  address: string;
  family: IpFamily;
};

type CliOptions = {
  url: URL;
  method: "GET" | "HEAD";
  timeoutMs: number;
  concurrency: number;
  acceptedStatus: StatusRange;
  includeIPv4: boolean;
  includeIPv6: boolean;
  manualIps: TargetIp[];
  noResolve: boolean;
};

type StatusRange = {
  min: number;
  max: number;
};

type CheckResult = {
  ip: TargetIp;
  ok: boolean;
  statusCode?: number;
  elapsedMs: number;
  error?: string;
};

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_STATUS_RANGE: StatusRange = { min: 200, max: 499 };

async function main() {
  const options = parseArgs(Bun.argv.slice(2));
  const hostname = options.url.hostname;

  console.log(`URL: ${options.url.toString()}`);
  console.log(`Host: ${hostname}`);
  console.log(`Method: ${options.method}`);

  const resolvedIps = options.noResolve
    ? []
    : await resolveHostIps(hostname, options);
  const ips = uniqueIps([...resolvedIps, ...options.manualIps]);

  if (ips.length === 0) {
    throw new Error(`No target IPs found for ${hostname}`);
  }

  console.log(`Target IPs: ${ips.length}`);
  for (const ip of ips) {
    console.log(`  - ${ip.address} (IPv${ip.family})`);
  }
  console.log("");

  const results = await mapWithConcurrency(ips, options.concurrency, (ip) =>
    checkIp(options, ip),
  );

  printResults(results, options.acceptedStatus);

  const failed = results.filter((result) => !result.ok);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function parseArgs(args: string[]): CliOptions {
  const urlArg = args.find((arg) => !arg.startsWith("--"));

  if (!urlArg) {
    printUsage();
    process.exit(2);
  }

  let url: URL;
  try {
    url = new URL(urlArg);
  } catch {
    throw new Error(`Invalid URL: ${urlArg}`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }

  const method = readOption(args, "--method", "HEAD").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new Error("--method must be GET or HEAD");
  }

  const timeoutMs = readPositiveInt(
    readOption(args, "--timeout", `${DEFAULT_TIMEOUT_MS}`),
    "--timeout",
  );
  const concurrency = readPositiveInt(
    readOption(args, "--concurrency", `${DEFAULT_CONCURRENCY}`),
    "--concurrency",
  );
  const acceptedStatus = parseStatusRange(
    readOption(
      args,
      "--status",
      `${DEFAULT_STATUS_RANGE.min}-${DEFAULT_STATUS_RANGE.max}`,
    ),
  );

  const includeIPv4 = args.includes("--ipv4") || !args.includes("--ipv6");
  const includeIPv6 = args.includes("--ipv6") || !args.includes("--ipv4");
  const manualIps = readRepeatedOptions(args, "--ip").flatMap(parseIpList);
  const noResolve = args.includes("--no-resolve");

  return {
    url,
    method,
    timeoutMs,
    concurrency,
    acceptedStatus,
    includeIPv4,
    includeIPv6,
    manualIps,
    noResolve,
  };
}

function readOption(args: string[], name: string, fallback: string): string {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) {
    return inline.slice(name.length + 1);
  }

  const index = args.indexOf(name);
  if (index >= 0) {
    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${name}`);
    }
    return value;
  }

  return fallback;
}

function readRepeatedOptions(args: string[], name: string): string[] {
  const values: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg.startsWith(`${name}=`)) {
      values.push(arg.slice(name.length + 1));
      continue;
    }

    if (arg === name) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${name}`);
      }

      values.push(value);
      index += 1;
    }
  }

  return values;
}

function readPositiveInt(value: string, name: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return parsed;
}

function parseIpList(value: string): TargetIp[] {
  return value
    .split(",")
    .map((ip) => ip.trim())
    .filter(Boolean)
    .map((address) => {
      const family = net.isIP(address);
      if (family !== 4 && family !== 6) {
        throw new Error(`Invalid IP address: ${address}`);
      }

      return { address, family };
    });
}

function parseStatusRange(value: string): StatusRange {
  const match = /^(\d{3})(?:-(\d{3}))?$/.exec(value);
  if (!match) {
    throw new Error("--status must look like 200 or 200-499");
  }

  const min = Number.parseInt(match[1], 10);
  const max = Number.parseInt(match[2] ?? match[1], 10);

  if (min < 100 || min > 599 || max < 100 || max > 599 || min > max) {
    throw new Error("--status must be within 100-599 and min <= max");
  }

  return { min, max };
}

async function resolveHostIps(
  hostname: string,
  options: Pick<CliOptions, "includeIPv4" | "includeIPv6" | "timeoutMs">,
): Promise<TargetIp[]> {
  const lookups: Array<Promise<TargetIp[]>> = [];

  if (options.includeIPv4) {
    lookups.push(
      withTimeout(dns.resolve4(hostname), options.timeoutMs)
        .then((records) =>
          records.map((address) => ({ address, family: 4 as const })),
        )
        .catch(() => []),
    );
  }

  if (options.includeIPv6) {
    lookups.push(
      withTimeout(dns.resolve6(hostname), options.timeoutMs)
        .then((records) =>
          records.map((address) => ({ address, family: 6 as const })),
        )
        .catch(() => []),
    );
  }

  const records = (await Promise.all(lookups)).flat();
  return uniqueIps(records);
}

function uniqueIps(records: TargetIp[]): TargetIp[] {
  const seen = new Set<string>();

  return records.filter((ip) => {
    const key = `${ip.family}:${ip.address}`;
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`DNS lookup timeout after ${timeoutMs}ms`)),
      timeoutMs,
    );

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function checkIp(options: CliOptions, ip: TargetIp): Promise<CheckResult> {
  const startedAt = performance.now();
  const isHttps = options.url.protocol === "https:";
  const transport = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  const port = options.url.port ? Number(options.url.port) : defaultPort;
  const path = `${options.url.pathname}${options.url.search}`;

  return new Promise((resolve) => {
    const req = transport.request(
      {
        protocol: options.url.protocol,
        hostname: options.url.hostname,
        servername: isHttps ? options.url.hostname : undefined,
        port,
        method: options.method,
        path,
        headers: {
          Host: options.url.host,
          "User-Agent": "cdn-check/0.1",
          Accept: "*/*",
        },
        family: ip.family,
        lookup: (_hostname, lookupOptions, callback) => {
          if (typeof lookupOptions === "object" && lookupOptions.all) {
            callback(null, [{ address: ip.address, family: ip.family }]);
            return;
          }

          callback(null, ip.address, ip.family);
        },
        timeout: options.timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          const elapsedMs = performance.now() - startedAt;
          const statusCode = res.statusCode ?? 0;
          const ok =
            statusCode >= options.acceptedStatus.min &&
            statusCode <= options.acceptedStatus.max;

          resolve({ ip, ok, statusCode, elapsedMs });
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`timeout after ${options.timeoutMs}ms`));
    });

    req.on("error", (error) => {
      const elapsedMs = performance.now() - startedAt;
      resolve({
        ip,
        ok: false,
        elapsedMs,
        error: normalizeError(error),
      });
    });

    req.end();
  });
}

function normalizeError(error: unknown): string {
  if (error instanceof Error) {
    const code = "code" in error ? String(error.code) : "";
    return code ? `${code}: ${error.message}` : error.message;
  }

  return String(error);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );
  await Promise.all(workers);

  return results;
}

function printResults(results: CheckResult[], statusRange: StatusRange) {
  const rows = results.map((result) => ({
    ip: result.ip.address,
    family: `IPv${result.ip.family}`,
    ok: result.ok ? "OK" : "FAIL",
    status: result.statusCode ? String(result.statusCode) : "-",
    time: `${Math.round(result.elapsedMs)}ms`,
    error: result.error ?? "",
  }));

  console.table(rows);

  const okCount = results.filter((result) => result.ok).length;
  const failedCount = results.length - okCount;

  console.log(
    `Result: ${okCount}/${results.length} OK, ${failedCount} failed. Accepted status: ${statusRange.min}-${statusRange.max}`,
  );
}

function printUsage() {
  console.error(`
Usage:
  bun run check <url> [--ip 1.2.3.4] [--no-resolve] [--method GET|HEAD] [--timeout 8000] [--concurrency 8] [--status 200-499] [--ipv4] [--ipv6]

Examples:
  bun run check https://www.example.com/
  bun run check https://www.example.com/health --method GET --status 200-399
  bun run check https://www.example.com/ --ip 1.2.3.4 --ip 5.6.7.8 --no-resolve
`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
