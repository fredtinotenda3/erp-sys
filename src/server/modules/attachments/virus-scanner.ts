// Virus scanning hook for uploads: ClamAV's clamd INSTREAM protocol over TCP (no extra library),
// or any VirusScanner a deployment injects.
//   CLAMD_HOST, CLAMD_PORT (default 3310), CLAMD_TIMEOUT_MS (default 30000)
//   ATTACHMENT_SCAN_REQUIRED=true -> fail closed: refuse uploads while the scanner is unreachable,
//   and serve only files scanned clean.
// Without a scanner, files are stored as 'not_scanned' and served (stated on the file, never hidden).
import net from "node:net";

export type ScanVerdict = { verdict: "clean"; engine: string } | { verdict: "infected"; engine: string; signature: string };

export interface VirusScanner {
  readonly engine: string;
  /** Throws when the scanner can't give a verdict (unreachable, timeout, scanner error). */
  scan(bytes: Uint8Array): Promise<ScanVerdict>;
}

let scanner: VirusScanner | null | undefined;

export function scanRequired(env: NodeJS.ProcessEnv = process.env) {
  return env.ATTACHMENT_SCAN_REQUIRED === "true";
}

/** clamd INSTREAM: "zINSTREAM\0", then <u32 big-endian length><chunk>..., then a zero-length chunk. */
export function clamdScanner(host: string, port = 3310, timeoutMs = 30_000): VirusScanner {
  const engine = `clamd@${host}:${port}`;
  return {
    engine,
    scan(bytes) {
      return new Promise<ScanVerdict>((resolve, reject) => {
        const sock = net.createConnection({ host, port });
        let reply = "";
        let settled = false;
        const done = (fn: () => void) => {
          if (settled) return;
          settled = true;
          sock.destroy();
          fn();
        };
        sock.setTimeout(timeoutMs, () => done(() => reject(new Error(`virus scanner timed out after ${timeoutMs} ms`))));
        sock.on("error", (err) => done(() => reject(new Error(`virus scanner unreachable: ${err.message}`))));
        sock.on("data", (d) => (reply += d.toString("utf8")));
        sock.on("end", () => {
          const r = reply.replace(/\0/g, "").trim();
          if (/^stream: OK$/i.test(r)) return done(() => resolve({ verdict: "clean", engine }));
          const found = r.match(/^stream: (.+) FOUND$/i);
          if (found) return done(() => resolve({ verdict: "infected", engine, signature: found[1]!.slice(0, 200) }));
          done(() => reject(new Error(`virus scanner error: ${r.slice(0, 200) || "no reply"}`)));
        });
        sock.on("connect", () => {
          sock.write("zINSTREAM\0");
          const CHUNK = 64 * 1024;
          for (let i = 0; i < bytes.byteLength; i += CHUNK) {
            const part = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
            const len = Buffer.alloc(4);
            len.writeUInt32BE(part.byteLength, 0);
            sock.write(len);
            sock.write(part);
          }
          sock.write(Buffer.alloc(4)); // end of stream
        });
      });
    },
  };
}

export function scannerFromEnv(env: NodeJS.ProcessEnv = process.env): VirusScanner | null {
  if (!env.CLAMD_HOST) return null;
  return clamdScanner(env.CLAMD_HOST, Number(env.CLAMD_PORT) || 3310, Number(env.CLAMD_TIMEOUT_MS) || 30_000);
}

export function currentScanner(): VirusScanner | null {
  if (scanner === undefined) scanner = scannerFromEnv();
  return scanner;
}

/** For tests and for deployments that use another scanning service. */
export function setVirusScanner(s: VirusScanner | null | undefined) {
  scanner = s;
}
