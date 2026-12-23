// The three WebDAV requests the suite sends without rclone. The first is a PROPFIND for a whole
// tree at once (`Depth: infinity`), which a hostile or careless client could use to make the serve
// walk the Drive. The second is a MOVE onto an existing file with `Overwrite: T`: rclone deletes
// the target before it moves, but another client pointed at the serve may not. The third is a
// PROPFIND of one folder (`Depth: 0`) for the quota properties, which rclone reads but does not
// show. Every other request goes through rclone (rclone.ts).

export interface RawAnswer {
  /** Undefined when the serve did not answer. */
  status?: number;
  body: string;
  /** Why no answer came, when none came. */
  error?: string;
}

/** `PROPFIND` with `Depth: infinity` on the folder `path` of the serve at `url`, with the serve's `credential` when it has one. */
export async function propfindWholeTree(url: string, path: string, credential?: string): Promise<RawAnswer> {
  const target = new URL(`${path.split("/").map(encodeURIComponent).join("/")}/`, url);
  try {
    const response = await fetch(target, {
      method: "PROPFIND",
      headers: { Depth: "infinity", "Content-Type": "application/xml", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      body: '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>',
      signal: AbortSignal.timeout(60_000),
    });
    return { status: response.status, body: await response.text() };
  } catch (error: unknown) {
    return { body: "", error: String(error) };
  }
}

/**
 * The body of rclone's PROPFIND for the space a remote has. It names the two RFC 4331 quota
 * properties, because RFC 4918's `allprop` does not include them.
 */
const QUOTA_PROPFIND = '<?xml version="1.0" ?><D:propfind xmlns:D="DAV:"><D:prop><D:quota-available-bytes/><D:quota-used-bytes/></D:prop></D:propfind>';

/**
 * `PROPFIND` with `Depth: 0` on the folder `path` of the serve at `url` (`""` for the served root),
 * with the serve's `credential` when it has one, for the quota properties: the request rclone makes
 * for the space a remote has.
 */
export async function propfindFolder(url: string, path: string, credential?: string): Promise<RawAnswer> {
  const target = new URL(path === "" ? "./" : `${path.split("/").map(encodeURIComponent).join("/")}/`, url);
  try {
    const response = await fetch(target, {
      method: "PROPFIND",
      headers: { Depth: "0", "Content-Type": "application/xml", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      body: QUOTA_PROPFIND,
      signal: AbortSignal.timeout(60_000),
    });
    return { status: response.status, body: await response.text() };
  } catch (error: unknown) {
    return { body: "", error: String(error) };
  }
}

/**
 * `MOVE` of the file `from` onto the existing file `to`, with `Overwrite: T`, on the serve at
 * `url`, with the serve's `credential` when it has one.
 */
export async function moveOverwriting(url: string, from: string, to: string, credential?: string): Promise<RawAnswer> {
  const at = (path: string) => new URL(path.split("/").map(encodeURIComponent).join("/"), url);
  try {
    const response = await fetch(at(from), {
      method: "MOVE",
      headers: { Destination: at(to).href, Overwrite: "T", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
    return { status: response.status, body: await response.text() };
  } catch (error: unknown) {
    return { body: "", error: String(error) };
  }
}
