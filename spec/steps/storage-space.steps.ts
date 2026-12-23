// The Proton storage the serve answers as the WebDAV quota properties, and what `df` on the mount
// shows of it.
//
// rclone reads `quota-used-bytes` and `quota-available-bytes` from a PROPFIND of the served root
// with `Depth: 0`, and its mount gives `df` a size of used plus available, in blocks of 4096
// bytes. The amounts the scenarios arrange are whole GiB, so they divide into blocks exactly.
import { Given, Then, When } from "@cucumber/cucumber";

import { claim, decode } from "./claims.ts";
import type { DriveWorld } from "./world.ts";

const GIB = 1024 ** 3;
/** The warning the serve writes when it cannot read the account's storage. */
const COULD_NOT_READ = "Could not read the Proton storage";

/** The `propstat` blocks of `body` whose status is `200`: a property listed empty in a `404` propstat is one the serve does not have. */
function found(body: string): string {
  const blocks = body.match(/<(?:[A-Za-z][\w.-]*:)?propstat[\s>][\s\S]*?<\/(?:[A-Za-z][\w.-]*:)?propstat>/g) ?? [];
  return blocks.filter((block) => /<(?:[A-Za-z][\w.-]*:)?status>[^<]*\s200\s/.test(block)).join("");
}

/** The text of the property `name` in the DAV: namespace, with any prefix; undefined when the answer has none in a `200` propstat. */
function property(body: string, name: string): string | undefined {
  return new RegExp(`<(?:[A-Za-z][\\w.-]*:)?${name}(?:\\s[^>]*)?>([^<]*)</(?:[A-Za-z][\\w.-]*:)?${name}>`).exec(found(body))?.[1]?.trim();
}

function storage(body: string): { used?: string; available?: string } {
  return { used: property(body, "quota-used-bytes"), available: property(body, "quota-available-bytes") };
}

const TIMES: Record<string, number> = { once: 1, twice: 2 };

Given(/^the Drive's account uses (\d+) GiB of its (\d+) GiB$/, function (this: DriveWorld, used: string, max: string) {
  this.seed.space = { used: Number(used) * GIB, max: Number(max) * GIB };
});

Given(/^the Drive fails the next request for the user record$/, function (this: DriveWorld) {
  this.failsNextUserRecord = true;
});

When(/^a WebDAV client asks about the served root(?: (\d+) times)?$/, async function (this: DriveWorld, times: string | undefined) {
  await this.askFolderProperties("", times ? Number(times) : 1);
});

When(/^a WebDAV client asks about the folder "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.askFolderProperties(path);
});

When(/^the user asks df about the mounted folder$/, async function (this: DriveWorld) {
  await this.askMountedFreeSpace();
});

Then(/^each answer about the served root says (\d+) GiB used and (\d+) GiB available$/, function (this: DriveWorld, used: string, available: string) {
  const answers = this.folderProperties.filter((each) => each.path === "");
  claim(answers.length > 0, () => `no WebDAV client asked about the served root.\n${this.whatHappened()}`);
  const want = { used: String(Number(used) * GIB), available: String(Number(available) * GIB) };
  answers.forEach(({ answer }, i) => {
    claim(answer.status === 207, () => `answer ${i + 1} about the served root is ${answer.status ?? `no answer (${answer.error})`}, not 207.\n${this.whatHappened()}`);
    const got = storage(answer.body);
    claim(
      got.used === want.used && got.available === want.available,
      () => `answer ${i + 1} about the served root says ${got.used ?? "no"} bytes used and ${got.available ?? "no"} bytes available, not ${want.used} and ${want.available}.\n${this.whatHappened()}`,
    );
  });
});

Then(/^(?:the|each) answer about (?:the served root|"([^"]*)") says nothing of the storage$/, function (this: DriveWorld, folder: string | null) {
  const path = folder ?? "";
  const about = folder === null ? "the served root" : `"${folder}"`;
  const answers = this.folderProperties.filter((each) => each.path === path);
  claim(answers.length > 0, () => `no WebDAV client asked about ${about}.\n${this.whatHappened()}`);
  answers.forEach(({ answer }, i) => {
    claim(answer.status === 207, () => `answer ${i + 1} about ${about} is ${answer.status ?? `no answer (${answer.error})`}, not 207.\n${this.whatHappened()}`);
    const got = storage(answer.body);
    claim(got.used === undefined && got.available === undefined, () => `answer ${i + 1} about ${about} says the storage.\n${this.whatHappened()}`);
  });
});

When(/^(\d+) minutes pass$/, async function (this: DriveWorld, minutes: string) {
  await this.pass(Number(minutes) * 60);
});

Then(/^the serve asked the Drive for the user record (once|twice)$/, async function (this: DriveWorld, times: string) {
  const control = this.control;
  claim(control, () => `no process printed a control channel to read the account through.\n${this.whatHappened()}`);
  const report = await control.account();
  claim(report.userRecordRequests === TIMES[times], () => `the serve asked the Drive for the user record ${report.userRecordRequests} times, not ${times}.\n${this.whatHappened()}`);
});

Then(/^the serve warned once that it could not read the Proton storage$/, async function (this: DriveWorld) {
  const serve = this.serve;
  claim(serve, () => `the serve was never started.\n${this.whatHappened()}`);
  const warnings = () => serve.process.stderr.split("\n").filter((line) => line.startsWith("warn: ") && line.includes(COULD_NOT_READ));
  await serve.process.waitFor(() => warnings().length > 0, 10_000);
  claim(warnings().length === 1, () => `the serve warned "${COULD_NOT_READ}" ${warnings().length} times, not once.\n${this.whatHappened()}`);
});

Then(/^df shows the mounted folder with a size of (\d+) GiB, of which (\d+) GiB is available$/, function (this: DriveWorld, size: string, available: string) {
  const outcome = this.mountedFreeSpace;
  claim(outcome, () => `no one asked df about the mounted folder.\n${this.whatHappened()}`);
  claim(outcome.exitCode === 0, () => `df exited ${outcome.exitCode}.\n${this.whatHappened()}`);
  // The header line, then one line: size and available, in bytes.
  const numbers = decode(outcome.stdout).trim().split("\n").at(-1)?.trim().split(/\s+/).map(Number) ?? [];
  const want = [Number(size) * GIB, Number(available) * GIB];
  claim(numbers[0] === want[0] && numbers[1] === want[1], () => `df shows a size of ${numbers[0]} bytes with ${numbers[1]} available, not ${want[0]} with ${want[1]}.\n${this.whatHappened()}`);
});
