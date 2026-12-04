// Reads of the head, the tail and the middle of a file, one after the other: what a thumbnailer
// or a media probe asks for when it opens a video.
//
// What it guards: a read that starts at byte 0 also fetches the file's last 4 MiB block, at the
// same time as its first, and the serve keeps that block, so the read of the tail that follows is
// served without a new fetch (#219). Each block takes the Drive 4 s to give. A serve that fetches
// each read's block only when the read comes waits for three blocks, 12 s or more; one that
// fetched the tail with the head waits for two, about 8 s. The 11 s budget leaves 3 s for the
// three clients' start-up and the copy of the bytes, which grow when CI runs scenarios in
// parallel (#227).
import { Then, When } from "@cucumber/cucumber";

import { claim } from "./claims.ts";
import type { DriveWorld } from "./world.ts";

/** How long the three reads took, from the start of the first to the end of the last, in ms. */
const readsMs = new WeakMap<DriveWorld, number>();
/** The byte each of the three reads started at. */
const offsets = new WeakMap<DriveWorld, number[]>();

When(
  /^the user reads (\d+) bytes of "([^"]*)" from its first byte, then from (\d+) bytes before its end, then from byte (\d+)$/,
  async function (this: DriveWorld, count: string, path: string, fromEnd: string, middle: string) {
    const file = this.seed.fileAt(path);
    claim(file, () => `the scenario arranged no file "${path}"`);
    const size = file.content.length;
    const starts = [0, size - Number(fromEnd), Number(middle)];
    offsets.set(this, starts);
    // The serve starts before the clock does, so the time is the reads' alone.
    await this.ensureServing();
    const began = performance.now();
    for (const offset of starts) await this.read(path, { offset, count: Number(count) });
    readsMs.set(this, performance.now() - began);
  },
);

Then(
  /^each of the three reads gives exactly those bytes of the file, and the three reads took ([\d.]+) seconds or less in all$/,
  function (this: DriveWorld, seconds: string) {
    const starts = offsets.get(this);
    claim(starts, () => "the scenario made no head, tail and middle reads");
    const reads = this.actionsOf("read").slice(-starts.length);
    claim(reads.length === starts.length, () => `${reads.length} reads were recorded, not ${starts.length}.\n${this.whatHappened()}`);
    reads.forEach((read, i) => {
      claim(read.outcome.exitCode === 0, () => `read ${i + 1}, of "${read.path}" from byte ${starts[i]}, failed.\n${this.whatHappened()}`);
      const file = this.seed.fileAt(read.path)?.content;
      claim(file, () => `the scenario arranged no file "${read.path}"`);
      const got = read.outcome.stdout;
      const want = file.subarray(starts[i], starts[i] + got.length);
      claim(got.length > 0 && got.length === want.length, () => `read ${i + 1} gave ${got.length} bytes.\n${this.whatHappened()}`);
      const differs = got.findIndex((byte, at) => byte !== want[at]);
      claim(differs === -1, () => `read ${i + 1}'s byte ${differs} is not the file's byte ${starts[i] + differs}.\n${this.whatHappened()}`);
    });
    const ms = readsMs.get(this);
    claim(ms !== undefined, () => "the scenario timed no reads");
    claim(ms <= Number(seconds) * 1000, () => `the three reads took ${(ms / 1000).toFixed(2)} s, not ${seconds} s or less.\n${this.whatHappened()}`);
  },
);
