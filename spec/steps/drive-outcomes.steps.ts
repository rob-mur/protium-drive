// The Thens about what the Drive holds after the user changed it. Each reads the Drive through
// the Receive arm's control channel, polling with a bound: the serve may answer a write before
// the Drive shows it.
import { Then } from "@cucumber/cucumber";

import { claim, decode, drive, holdsContaining } from "./claims.ts";
import type { DriveWorld } from "./world.ts";

// --- the mount ----------------------------------------------------------------------------------

Then(/^within (\d+) seconds the Drive holds "([^"]*)" containing "([^"]*)"$/, async function (this: DriveWorld, seconds: string, path: string, text: string) {
  await drive(this, (control) => holdsContaining(control, path, text), Number(seconds) * 1000);
});

/** The UID the arranged Drive gave the node at `path`. */
function arranged(world: DriveWorld, path: string): string {
  const uid = world.uids.get(path);
  claim(uid, () => `no Given arranged "${path}" on the Drive`);
  return uid;
}

// A delete through the mount trashes: the arranged node is the one node in the trash, so a folder
// went there whole, not file by file, and nothing was deleted for ever (the Drive has no such call).
Then(/^within (\d+) seconds the Drive's trash holds only "([^"]*)", which is no longer in its folder$/, async function (this: DriveWorld, seconds: string, path: string) {
  const uid = arranged(this, path);
  await drive(
    this,
    async (control) => {
      const trashed = await control.trashed();
      if (trashed.length !== 1 || trashed[0]!.uid !== uid) {
        const named = trashed.map((node) => `"${node.name}" (${node.uid})`).join(", ") || "nothing";
        return `the Drive's trash holds ${named}, not "${path}" (${uid}) alone`;
      }
      return (await control.nodeIfAny(path)) ? `the Drive still holds "${path}" outside the trash` : undefined;
    },
    Number(seconds) * 1000,
  );
});

// A rename or a move through the mount keeps the node: same UID, so its history and share links stay.
Then(
  /^within (\d+) seconds the Drive holds "([^"]*)" as the node that was "([^"]*)", containing "([^"]*)", and holds no "([^"]*)"$/,
  async function (this: DriveWorld, seconds: string, path: string, was: string, text: string, gone: string) {
    const uid = arranged(this, was);
    await drive(
      this,
      async (control) => {
        const node = await control.nodeIfAny(path);
        if (!node) return `the Drive holds no "${path}" outside the trash`;
        if (node.uid !== uid) return `"${path}" is the node ${node.uid}, not ${uid}, the node that was "${was}"`;
        if ((await control.nodeIfAny(gone)) !== undefined) return `the Drive still holds "${gone}"`;
        return holdsContaining(control, path, text);
      },
      Number(seconds) * 1000,
    );
  },
);

// A MOVE onto an existing file replaces it, and trashes the replaced file, so it stays
// recoverable: the moved node has the target name, and the node that had it is the one in the trash.
Then(
  /^the serve answered the move with (\d+), and within (\d+) seconds the Drive holds "([^"]*)" as the node that was "([^"]*)", containing "([^"]*)", its trash holds only the "([^"]*)" it replaced, and it holds no "([^"]*)"$/,
  async function (this: DriveWorld, status: string, seconds: string, path: string, was: string, text: string, replaced: string, gone: string) {
    const move = this.overwritingMove;
    claim(move, () => `no MOVE onto an existing file was recorded.\n${this.whatHappened()}`);
    claim(move.answer.status === Number(status), () => `the serve answered the MOVE with ${move.answer.status ?? "nothing"}, not ${status}.\n${this.whatHappened()}`);
    const uid = arranged(this, was);
    const replacedUid = arranged(this, replaced);
    await drive(
      this,
      async (control) => {
        const node = await control.nodeIfAny(path);
        if (!node) return `the Drive holds no "${path}" outside the trash`;
        if (node.uid !== uid) return `"${path}" is the node ${node.uid}, not ${uid}, the node that was "${was}"`;
        const trashed = await control.trashed();
        if (trashed.length !== 1 || trashed[0]!.uid !== replacedUid) {
          const named = trashed.map((each) => `"${each.name}" (${each.uid})`).join(", ") || "nothing";
          return `the Drive's trash holds ${named}, not the "${replaced}" (${replacedUid}) it replaced alone`;
        }
        if ((await control.nodeIfAny(gone)) !== undefined) return `the Drive still holds "${gone}"`;
        return holdsContaining(control, path, text);
      },
      Number(seconds) * 1000,
    );
  },
);

Then(/^within (\d+) seconds the Drive holds the folder "([^"]*)"$/, async function (this: DriveWorld, seconds: string, path: string) {
  await drive(
    this,
    async (control) => {
      const node = await control.nodeIfAny(path);
      if (!node) return `the Drive holds no "${path}" outside the trash`;
      return node.type === "folder" ? undefined : `"${path}" is a ${node.type}`;
    },
    Number(seconds) * 1000,
  );
});

// A change to a file through the mount is a new revision of the same node: same UID, so its
// history and share links stay, and the active revision holds the change, size and content.
Then(
  /^within (\d+) seconds the Drive holds "([^"]*)" as the node it was, with (\d+) revisions, the active one containing "([^"]*)"$/,
  async function (this: DriveWorld, seconds: string, path: string, count: string, text: string) {
    const uid = arranged(this, path);
    await drive(
      this,
      async (control) => {
        const node = await control.nodeIfAny(path);
        if (!node) return `the Drive holds no "${path}" outside the trash`;
        if (node.uid !== uid) return `"${path}" is the node ${node.uid}, not ${uid}, the node it was`;
        const revisions = await control.revisions(path);
        if (revisions.length !== Number(count)) return `"${path}" has ${revisions.length} revisions, not ${count}`;
        const active = revisions.at(-1)!;
        const size = new TextEncoder().encode(text).length;
        if (active.state !== "active" || active.size !== size) return `the last revision of "${path}" is ${active.state} of ${active.size} bytes, not active of ${size}`;
        return holdsContaining(control, path, text);
      },
      Number(seconds) * 1000,
    );
  },
);

Then(/^within (\d+) seconds the Drive's revisions of "([^"]*)" hold "([^"]*)", then "([^"]*)"$/, async function (this: DriveWorld, seconds: string, path: string, first: string, second: string) {
  await drive(
    this,
    async (control) => {
      const revisions = await control.revisions(path);
      const held = await Promise.all(revisions.map(async (revision) => decode(await control.content(path, revision.uid))));
      const want = [first, second];
      return JSON.stringify(held) === JSON.stringify(want) ? undefined : `the revisions of "${path}" hold ${JSON.stringify(held)}, oldest first, not ${JSON.stringify(want)}`;
    },
    Number(seconds) * 1000,
  );
});

// A trash the Drive refused leaves the node where it was: same UID, out of the trash.
Then(/^the Drive holds "([^"]*)" as the node it was, outside its trash, and its trash holds nothing$/, async function (this: DriveWorld, path: string) {
  const uid = arranged(this, path);
  await drive(this, async (control) => {
    const node = await control.nodeIfAny(path);
    if (!node) return `the Drive holds no "${path}" outside the trash`;
    if (node.uid !== uid) return `"${path}" is the node ${node.uid}, not ${uid}, the node it was`;
    const trashed = await control.trashed();
    return trashed.length === 0 ? undefined : `the Drive's trash holds ${trashed.map((each) => `"${each.name}" (${each.uid})`).join(", ")}`;
  }, 0);
});

// A refused upload of a new file leaves nothing: no node at the path, in or out of the trash.
Then(/^the Drive holds no part of "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  const name = path.split("/").at(-1);
  await drive(this, async (control) => {
    if (await control.nodeIfAny(path)) return `the Drive holds "${path}"`;
    const trashed = (await control.trashed()).filter((node) => node.name === name);
    return trashed.length === 0 ? undefined : `the Drive's trash holds "${name}"`;
  }, 0);
});

// A refused new revision leaves the file as it was: same node, and its one revision still active.
Then(/^the Drive keeps "([^"]*)" as the node it was, with its one revision "([^"]*)" still the active one$/, async function (this: DriveWorld, path: string, text: string) {
  const uid = arranged(this, path);
  await drive(this, async (control) => {
    const node = await control.nodeIfAny(path);
    if (!node) return `the Drive holds no "${path}" outside the trash`;
    if (node.uid !== uid) return `"${path}" is the node ${node.uid}, not ${uid}, the node it was`;
    const revisions = await control.revisions(path);
    const states = revisions.map((revision) => revision.state);
    if (states.length !== 1 || states[0] !== "active") return `"${path}" has the revisions ${JSON.stringify(states)}, not one active revision`;
    return holdsContaining(control, path, text);
  }, 0);
});
