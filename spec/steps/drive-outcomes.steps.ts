// The Thens about what the Drive holds after the user changed it. Each reads the Drive through
// the Receive arm's control channel, polling with a bound: the serve may answer a write before
// the Drive shows it.
import { Then } from "@cucumber/cucumber";

import type { Control } from "../support/send/control.ts";
import { claim, decode, drive } from "./claims.ts";
import type { DriveWorld } from "./world.ts";

/** Why the Drive does not hold `path` containing `text` outside the trash, or undefined. */
async function holdsContaining(control: Control, path: string, text: string): Promise<string | undefined> {
  const node = await control.nodeIfAny(path);
  if (!node) return `the Drive holds no "${path}" outside the trash`;
  if (node.type !== "file") return `"${path}" is a ${node.type}`;
  const content = decode(await control.content(path));
  return content === text ? undefined : `"${path}" contains "${content}", not "${text}"`;
}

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
