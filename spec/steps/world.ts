// The DSL layer's World: the one object every step definition reaches the product through.
// Steps speak the project's words and call the Send arm modules under spec/support/send/;
// they never name a command line, a port or a protocol themselves.
//
// The rules the steps keep (rob/continuous-delivery#657):
// - A Given arranges data on this World only: the Drive, the account, the faults, what Proton
//   requires. It starts no process and calls no control channel.
// - A When acts and records what happened, and asserts nothing: it never throws. The first When
//   that needs the product writes the arranged Drive, signs the user in (unless a Given says they
//   have not) and starts the serve on it. A binary that does not start is a recorded outcome.
// - The one Then of a scenario asserts all it claims, positive evidence first. A Then that reads
//   the Drive after a write polls the control channel with a bound; nothing sleeps.
import { answersHttp, poll } from "@cd-pipeline/support";
import { After, type IWorldOptions, setDefaultTimeout, setWorldConstructor, World } from "@cucumber/cucumber";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DriveSeed, parentOf } from "../support/drive-seed.ts";
import { type Answer, Binary, type Home, indent, type Running } from "../support/send/binary.ts";
import { type CallCounts, Control, CONTROL_LINE, type Fault, type Requirements } from "../support/send/control.ts";
import { listeningAddresses, listeningPorts, type LocalAnswer, type ProcessView, processTree, rawRequest } from "../support/send/local.ts";
import {
  freeSpaceMounted,
  isMounted,
  leaveKilledMount,
  listMounted,
  makeFolderMounted,
  mountIds,
  type MountOutcome,
  moveMounted,
  readMounted,
  removeMounted,
  removeTreeMounted,
  statMounted,
  truncateMounted,
  unmount,
  writeMounted,
} from "../support/send/mount.ts";
import { describe as describeOutcome, type Outcome, Rclone, refusal } from "../support/send/rclone.ts";
import { moveOverwriting, propfindFolder, propfindWholeTree, type RawAnswer } from "../support/send/webdav.ts";

// A listing of 5000 photos through a cold serve, or a mount, takes a while.
setDefaultTimeout(300_000);

/** How long a process of the binary gets to start, or to end on its own. */
const START_MS = 30_000;
/**
 * How long one sign-in link waits for an approval before it times out: the account module's
 * first 5 s delay, then its 10 minutes of polls (vendor/proton-drive-sdk-account/authWeb.ts).
 */
const SIGN_IN_LINK_LIFETIME_S = 5 + 10 * 60;
/** How long the binary gets to mount the Drive. */
const MOUNT_MS = 60_000;
/** How long a Then waits for the Drive to show a write the serve has answered. */
const SETTLE_MS = 10_000;

/**
 * The port a fresh serve or mount is started on: 0, so the system gives it a free one and the
 * process prints which. A port picked here and then given to the binary could be taken by another
 * scenario's process first, as the suite runs scenarios in parallel (#226).
 */
const ANY_PORT = 0;
/** The line a serve prints once it listens, with the URL it listens at. */
const SERVING_LINE = /^.*Serving Proton Drive .* at (http:\/\/\S+)$/m;
/** The line a mount prints once its serve listens, with the URL rclone mounts. */
const MOUNTING_LINE = /^.*Mounting (http:\/\/\S+) at /m;
/** The URL of a process that never said where it listens: nothing answers on port 0. */
const NOWHERE = "http://127.0.0.1:0/";

/** The mount's option that sets rclone's dir cache time. */
export const DIR_CACHE_TIME_FLAG = "--dir-cache-time";

/** The option that sets how much the binary logs, for pdm and the rclone it runs. */
export const LOG_LEVEL_FLAG = "--log-level";
/** The environment variable that sets the same as LOG_LEVEL_FLAG. */
export const LOG_LEVEL_VARIABLE = "PDM_LOG_LEVEL";

/** The scenario's own directories, under one temporary directory. */
interface Scratch {
  root: string;
  /** The Receive arm's `DIR`: the Drive and the account. */
  drive: string;
  /** `--state-dir`: not created here, so the binary creates it with its own mode. */
  state: string;
  home: Home;
  mountpoint: string;
}

/** A running serve, or the serve a mount runs. */
export interface Serving {
  process: Running;
  url: string;
  /** The Receive arm's control channel, once the process has printed it. */
  control?: Control;
  /** The credential a client must send, when the process demands one the World knows. */
  credential?: string;
}

export type ActionKind = "list" | "stat" | "read" | "write" | "delete" | "make folder" | "remove folder" | "move";

/** One thing the user did through a WebDAV client, with the Drive's calls before and after it. */
export interface Action {
  kind: ActionKind;
  path: string;
  outcome: Outcome;
  callsBefore?: CallCounts;
  callsAfter?: CallCounts;
}

/** One request another program on the machine sent straight to the port. */
export interface LocalRequestRecord {
  /** What the program was, for the failure message. */
  who: string;
  path: string;
  answer: LocalAnswer;
  callsBefore?: CallCounts;
  callsAfter?: CallCounts;
}

/** What a starting mount said it was ready, with whether the folder was mounted when it came. */
export interface Readiness {
  /** The first time the mount's output held a line that says it is mounted at the folder. */
  line?: { mounted: boolean };
}

/** One poll of the Drive's event scheduler. */
export interface EventRead {
  /** The scopes the scheduler polled; undefined when the poll failed. */
  scopes?: string[];
  callsBefore?: CallCounts;
  callsAfter?: CallCounts;
}

export class DriveWorld extends World {
  readonly binary: Binary;
  answer?: Answer;

  // --- what the Givens arrange ------------------------------------------------
  readonly seed = new DriveSeed();
  signedIn = true;
  readonly faults: Fault[] = [];
  /** What Proton's requirement headers say on each Drive call of the serve; none when empty. */
  readonly requirements: Requirements = {};
  refusesNextRefresh = false;
  /** The Drive fails the serve's next request for the user record (`/core/v4/users`). */
  failsNextUserRecord = false;
  /** Proton refused the stored session before the scenario's first When. */
  sessionRefused = false;
  root?: string;
  host?: string;
  /** The user reaches the Drive through a mount; the first When at the mount point mounts it. */
  mounted = false;
  /** The folder the user mounts the Drive at, before the mount: an empty folder unless a Given says otherwise. */
  mountFolder: { kind: "empty" } | { kind: "missing" } | { kind: "left mounted" } | { kind: "holds"; file: string } = { kind: "empty" };
  /** The mount's dir cache time, as the user writes it; unset, the mount's default. */
  dirCacheTime?: string;
  /** The log level the user gives the serve or the mount with LOG_LEVEL_FLAG; unset, none. */
  logLevel?: string;
  /** The value of LOG_LEVEL_VARIABLE in the environment the user starts the mount in; unset, none. */
  logLevelVariable?: string;
  /**
   * The file the user keeps the serve's credential in, with its mode; unset, the serve has no
   * credential file. The user's own client sends the credential.
   */
  credentialFile?: { mode: number };
  /** The serve's credential, as the file holds it. */
  readonly credential = randomBytes(32).toString("hex");
  /** The user starts the serve with `--no-credential`. */
  noCredential = false;
  /** The user cannot write to the serve's state folder once they have signed in. */
  stateReadOnly = false;
  /**
   * An open handle on the state folder after it was removed, for a scenario where the user cannot
   * write to it: nothing can be made in a removed folder, even by root, which a folder mode does
   * not stop. The serve reaches the folder through the handle.
   */
  private removedState?: number;
  /**
   * The credential a serve without a credential file made in its state folder, as the user read
   * it the first time; a restarted serve must take the same one.
   */
  madeCredential?: string;

  // --- what the Whens record --------------------------------------------------
  /** The UID of each node the arranged Drive held, by path. */
  uids = new Map<string, string>();
  /** The sign-in the arrangement made, for a scenario where the user has signed in. */
  setupSignIn?: Running;
  /** The sign-ins a When made, last last. */
  readonly signIns: Running[] = [];
  /** A sign-in a When started and stopped once it printed its URL. */
  startedSignIn?: Running;
  /** A sign-in a When started and let end on its own, or stopped after START_MS. */
  signInAttempt?: Running;
  /** Whether that sign-in ended on its own within START_MS. */
  signInAttemptEnded?: boolean;
  /** The serve the arrangement ran to have Proton refuse the stored session. */
  private refusingServe?: Running;
  /** Whether the state directory held a session just before the user signed out. */
  sessionBeforeSignOut?: boolean;
  serve?: Serving;
  secondServe?: Running;
  mount?: Serving & { mountpoint: string };
  readonly actions: Action[] = [];
  readonly eventReads: EventRead[] = [];
  wholeTree?: { answer: RawAnswer; callsBefore?: CallCounts; callsAfter?: CallCounts };
  /** A raw `MOVE` onto an existing file, with `Overwrite: T`, that a WebDAV client sent to the serve. */
  overwritingMove?: { from: string; to: string; answer: RawAnswer };
  /** The raw `PROPFIND`s with `Depth: 0` a WebDAV client sent to the serve, oldest first. */
  readonly folderProperties: { path: string; answer: RawAnswer }[] = [];
  /** What `df` said about the mounted folder. */
  mountedFreeSpace?: MountOutcome;
  mountedRead?: { file: MountOutcome; folder: MountOutcome };
  mountedWrite?: MountOutcome;
  /**
   * An upload the mount tried during a rate-limit pause: how many times the mount's serve had
   * refused it as the pause ended, and the Drive's calls then.
   */
  pausedUpload?: { path: string; refusals: number; callsAtEnd?: CallCounts };
  /**
   * A delete the user made at the mount point whose trash was to go out during a rate-limit pause:
   * whether the listing that was to start the pause met its rate limit, how many trashes had
   * reached the Drive by then, and whether the serve then said the trash of the path did not happen.
   */
  pausedTrash?: { path: string; deleted: MountOutcome; rateLimitMet?: boolean; trashedBeforePause?: number; sent?: boolean };
  /** The deletes, moves and new folders the user made at the mount point, oldest first. */
  readonly mountedChanges: { what: string; outcome: MountOutcome }[] = [];
  /** A `mount` a When ran to its end, and what the folder held after it. */
  mountRun?: { answer: Answer; folderAfter?: string[] };
  readonly localRequests: LocalRequestRecord[] = [];
  /** The mount's processes, as another program read them from the process table. */
  mountProcesses?: ProcessView[];
  /** The addresses the serve's port listened on, as another program read them. */
  serveListensOn?: string[];
  mountedListings: { path: string; outcome: MountOutcome }[] = [];
  /** What the mount said while it started, from its start until it said it was ready. */
  readonly readiness: Readiness = {};
  /** The mounts that ended before the one in `mount` started, oldest first. */
  endedMounts: (Serving & { mountpoint: string })[] = [];
  /** Whether the folder was mounted just before a When stopped the mount. */
  mountedBeforeStop?: boolean;
  /** The `migrate-node-keys` run a When made. */
  migration?: { path: string; answer: Answer };
  /** What went wrong while acting, for the Then's failure message. */
  readonly troubles: string[] = [];

  private scratch?: Scratch;
  private arranged = false;
  private faultsSet = false;
  private readonly processes: Running[] = [];
  /** The ids of the dead mounts the arranged folder was left with; a new mount is any other. */
  private deadMounts?: string[];

  constructor(options: IWorldOptions) {
    super(options);
    this.binary = Binary.fromEnvironment();
  }

  lastAnswer(): Answer {
    if (!this.answer) throw new Error("no step has asked the binary anything yet");
    return this.answer;
  }

  get dirs(): Scratch {
    if (!this.scratch) {
      const root = mkdtempSync(join(tmpdir(), "pdm-spec-"));
      const home = join(root, "home");
      mkdirSync(home);
      this.scratch = { root, drive: join(root, "drive"), state: join(root, "state"), home: { home }, mountpoint: join(root, "mnt") };
    }
    return this.scratch;
  }

  // --- the binary's own commands ----------------------------------------------

  /** Runs a command of the binary that ends on its own, in the scenario's home. Never throws. */
  runBinary(args: string[]): Answer {
    try {
      return this.binary.run(args, this.dirs.home);
    } catch (error: unknown) {
      return { exitCode: -1, stdout: "", stderr: `'protium-drive ${args.join(" ")}' did not run: ${String(error)}` };
    }
  }

  private start(args: string[], variables: Record<string, string> = {}): Running {
    const running = this.binary.start(args, this.dirs.home, variables);
    this.processes.push(running);
    return running;
  }

  private signInArgs(): string[] {
    return ["auth", "login", "--state-dir", this.dirs.state, "--fake-drive", this.dirs.drive];
  }

  /** `auth login`, approved through the Receive arm's account as the user approves it in a browser. */
  async signIn(): Promise<Running> {
    const running = this.start(this.signInArgs());
    await running.waitFor((p) => Control.fromOutput(p.output) !== undefined, START_MS);
    const control = Control.fromOutput(running.output);
    if (!control) {
      this.trouble(`signing in printed no control channel: ${running.describe()}`);
      if (running.running) await running.stop();
      return running;
    }
    const waits = await running.waitFor(async () => ((await quietly(() => control.account()))?.signIns.pending ?? 0) >= 1, START_MS);
    if (waits) await this.attempt("approving the sign-in", () => control.approveSignIn());
    else this.trouble(`no sign-in waited for an approval: ${running.describe()}`);
    if (!(await running.waitForEnd(START_MS))) {
      this.trouble(`signing in did not end within ${START_MS / 1000} s of the approval`);
      await running.stop();
    }
    return running;
  }

  /**
   * `auth login`, through `timeouts` sign-in links that time out on the Receive arm's clock while
   * no one approves them. With `approve`, the user then approves the next link; without, the
   * sign-in gets START_MS to end on its own.
   */
  async signInThroughTimeouts(timeouts: number, approve: boolean): Promise<void> {
    await this.arrange();
    const running = this.start(this.signInArgs());
    this.signIns.push(running);
    await running.waitFor((p) => Control.fromOutput(p.output) !== undefined, START_MS);
    const control = Control.fromOutput(running.output);
    if (!control) {
      this.trouble(`signing in printed no control channel: ${running.describe()}`);
      if (running.running) await running.stop();
      return;
    }
    const linkWaits = async (link: number) => {
      const waits = await running.waitFor(async () => {
        const signIns = (await quietly(() => control.account()))?.signIns;
        return !!signIns && signIns.started >= link && signIns.pending >= 1;
      }, START_MS);
      if (!waits) this.trouble(`sign-in link ${link} did not wait for an approval: ${running.describe()}`);
      return waits;
    };
    for (let link = 1; link <= timeouts; link++) {
      if (!(await linkWaits(link))) break;
      await this.attempt(`letting sign-in link ${link} time out`, () => control.advanceClock(SIGN_IN_LINK_LIFETIME_S));
    }
    if (approve && running.running && (await linkWaits(timeouts + 1))) {
      await this.attempt(`approving sign-in link ${timeouts + 1}`, () => control.approveSignIn());
    }
    if (!(await running.waitForEnd(START_MS))) {
      this.trouble(`signing in did not end within ${START_MS / 1000} s`);
      await running.stop();
    }
  }

  /** Starts `auth login`, keeps what it prints until it prints a URL, and stops it there. */
  async startSigningIn(): Promise<void> {
    await this.arrange();
    const running = this.start(this.signInArgs());
    await running.waitFor((p) => /https:\/\/\S+/.test(p.output), START_MS);
    this.startedSignIn = running;
    await running.stop();
  }

  async signInAgain(): Promise<void> {
    await this.arrange();
    this.signIns.push(await this.signIn());
  }

  /** Starts `auth login` and gives it START_MS to end on its own; no one approves it. */
  async trySigningIn(): Promise<void> {
    await this.arrange();
    const running = this.start(this.signInArgs());
    this.signInAttempt = running;
    this.signInAttemptEnded = await running.waitForEnd(START_MS);
    if (!this.signInAttemptEnded) await running.stop();
  }

  async askStatus(): Promise<void> {
    await this.arrange();
    this.answer = this.runBinary(["auth", "status", "--state-dir", this.dirs.state]);
  }

  async signOut(): Promise<void> {
    await this.arrange();
    this.sessionBeforeSignOut = existsSync(this.sessionFile());
    this.answer = this.runBinary(["auth", "logout", "--state-dir", this.dirs.state]);
  }

  sessionFile(): string {
    return join(this.dirs.state, "session.json");
  }

  /** The access and refresh tokens the Receive arm's account issued (fake-drive/account.ts, `AccountState`). */
  issuedTokens(): string[] {
    try {
      const account = JSON.parse(readFileSync(join(this.dirs.drive, "account.json"), "utf8")) as {
        sessions?: Record<string, { accessToken: string; refreshToken: string }>;
      };
      return Object.values(account.sessions ?? {}).flatMap((session) => [session.accessToken, session.refreshToken]);
    } catch {
      return [];
    }
  }

  // --- the serve ---------------------------------------------------------------

  /**
   * The first When that needs the product: writes the arranged Drive, then signs the user in
   * unless a Given said they have not.
   */
  private async arrange(): Promise<void> {
    if (this.arranged) return;
    this.arranged = true;
    try {
      this.uids = this.seed.write(this.dirs.drive);
    } catch (error: unknown) {
      this.trouble(`the arranged Drive could not be written: ${String(error)}`);
    }
    if (this.credentialFile) {
      try {
        writeFileSync(this.credentialPath(), `${this.credential}\n`);
        chmodSync(this.credentialPath(), this.credentialFile.mode);
      } catch (error: unknown) {
        this.trouble(`the credential file could not be written: ${String(error)}`);
      }
    }
    if (this.signedIn) this.setupSignIn = await this.signIn();
    if (this.sessionRefused) await this.refuseTheSession();
    if (this.stateReadOnly) {
      try {
        mkdirSync(this.dirs.state, { recursive: true, mode: 0o700 });
        this.removedState = openSync(this.dirs.state, "r");
        rmSync(this.dirs.state, { recursive: true });
      } catch (error: unknown) {
        this.trouble(`the state folder could not be made one nothing can be written to: ${String(error)}`);
      }
    }
  }

  /** Where a serve without a credential file keeps the credential it makes. */
  madeCredentialPath(): string {
    return join(this.dirs.state, "serve-credential");
  }

  /**
   * The credential the user's client sends to a serve: the one in the user's own file, else the
   * one the serve made in its state folder (read once, the first time it is there), else none.
   */
  private serveCredential(): string | undefined {
    if (this.credentialFile) return this.credential;
    if (this.madeCredential === undefined && existsSync(this.madeCredentialPath())) {
      this.madeCredential = readFileSync(this.madeCredentialPath(), "utf8").trim();
    }
    return this.madeCredential;
  }

  private credentialPath(): string {
    return join(this.dirs.root, "credential");
  }

  /**
   * Has Proton refuse the stored session: a serve whose account refuses the next refresh, an
   * expired access token and one listing, then the serve stops.
   */
  private async refuseTheSession(): Promise<void> {
    const running = this.start(this.serveArgs(ANY_PORT));
    this.refusingServe = running;
    const url = await listening(running, SERVING_LINE, this.hidesInfo(), START_MS);
    if (!url) {
      this.trouble(`the serve that was to have the session refused did not say it listens, or did not answer there: ${running.describe()}`);
    }
    const control = Control.fromOutput(running.output);
    if (control) {
      await this.attempt("making the account refuse the next refresh", () => control.refuseNextRefresh());
      await this.attempt("expiring the access token", () => control.expireAccessToken());
      await new Rclone(url ?? NOWHERE, undefined, this.serveCredential()).list("");
    } else this.trouble("the serve that was to have the session refused printed no control channel");
    await running.stop();
  }

  private serveArgs(port: number): string[] {
    return [
      "serve",
      "--port",
      String(port),
      "--state-dir",
      this.removedState === undefined ? this.dirs.state : `/proc/${process.pid}/fd/${this.removedState}`,
      "--fake-drive",
      this.dirs.drive,
      ...(this.host ? ["--host", this.host] : []),
      ...(this.root ? ["--root", this.root] : []),
      ...(this.credentialFile ? ["--credential-file", this.credentialPath()] : []),
      ...(this.noCredential ? ["--no-credential"] : []),
      ...this.logLevelArgs(),
    ];
  }

  /** The user's WebDAV client of `serving`: it sends the credential the serve demands. */
  private client(serving: Serving): Rclone {
    return new Rclone(serving.url, undefined, serving.credential);
  }

  /** Whether the binary runs at a log level that hides its info lines, so it never says where it listens. */
  private hidesInfo(): boolean {
    const level = this.logLevel ?? this.logLevelVariable;
    return level === "warn" || level === "error";
  }

  private logLevelArgs(): string[] {
    return this.logLevel === undefined ? [] : [LOG_LEVEL_FLAG, this.logLevel];
  }

  /** The process that serves the arranged Drive: the mount when a Given said the user mounts it, else the serve. */
  private serving(): Promise<Serving> {
    return this.mounted ? this.ensureMounted() : this.ensureServing();
  }

  /** The serve, started (or started again after it stopped) on the arranged Drive. */
  async ensureServing(): Promise<Serving> {
    await this.arrange();
    if (this.serve?.process.running) return this.serve;
    const running = this.start(this.serveArgs(ANY_PORT));
    const serve: Serving = { process: running, url: NOWHERE };
    this.serve = serve;
    const url = await listening(running, SERVING_LINE, this.hidesInfo(), START_MS);
    if (url) serve.url = url;
    else this.trouble(`the serve did not say it listens, or did not answer there, within ${START_MS / 1000} s: ${running.describe()}`);
    serve.control = Control.fromOutput(running.output);
    serve.credential = this.serveCredential();
    await this.setFaults(serve);
    return serve;
  }

  /**
   * Runs `migrate-node-keys` on the Drive under `path`. Starts the serve first, so the Thens have
   * a control channel to read the Drive through; the command and the serve share the Drive.
   */
  async migrateNodeKeys(path: string): Promise<void> {
    await this.ensureServing();
    const answer = this.runBinary(["migrate-node-keys", path, "--state-dir", this.dirs.state, "--fake-drive", this.dirs.drive]);
    this.migration = { path, answer };
  }

  async startServe(host?: string): Promise<void> {
    if (host) this.host = host;
    await this.ensureServing();
  }

  /** A second serve on the same state directory, given the time to start or to give up. */
  async startSecondServe(): Promise<void> {
    await this.arrange();
    const running = this.start(this.serveArgs(ANY_PORT));
    await running.waitForEnd(START_MS);
    this.secondServe = running;
  }

  async killServe(): Promise<void> {
    await this.serve?.process.kill();
  }

  async restartServe(): Promise<void> {
    await this.serve?.process.stop();
    await this.ensureServing();
  }

  /** Whether the serve is running and answers HTTP. */
  async serveAnswers(): Promise<boolean> {
    return !!this.serve?.process.running && (await answersHttp(this.serve.url));
  }

  /** The arranged faults, the refused refresh and the requirements, set once, on the first process with a Receive arm. */
  private async setFaults(serving: Serving): Promise<void> {
    const requires = Object.keys(this.requirements).length > 0;
    if (this.faultsSet || (this.faults.length === 0 && !this.refusesNextRefresh && !this.failsNextUserRecord && !requires)) return;
    this.faultsSet = true;
    const control = serving.control;
    if (!control) {
      this.trouble("the binary printed no control channel, so the arranged faults were never set");
      return;
    }
    for (const fault of this.faults) await this.attempt(`setting the fault ${JSON.stringify(fault)}`, () => control.addFault(fault));
    if (this.refusesNextRefresh) await this.attempt("making the account refuse the next refresh", () => control.refuseNextRefresh());
    if (this.failsNextUserRecord) await this.attempt("making the account fail the next user-record request", () => control.failNextUserRecord());
    if (requires) await this.attempt(`setting the requirements ${JSON.stringify(this.requirements)}`, () => control.setRequirements(this.requirements));
  }

  // --- a WebDAV client ------------------------------------------------------------

  private async act(kind: ActionKind, path: string, run: (client: Rclone) => Promise<Outcome>): Promise<Action> {
    const serving = await this.ensureServing();
    const callsBefore = await this.calls(serving);
    const outcome = await run(this.client(serving));
    const action: Action = { kind, path, outcome, callsBefore, callsAfter: await this.calls(serving) };
    this.actions.push(action);
    return action;
  }

  async list(path: string): Promise<void> {
    await this.act("list", path, (client) => client.list(path));
  }

  /** Lists `path` `times` times; after each refusal, the Receive arm's clock moves on by its `Retry-After`. */
  async listWaitingOutPauses(path: string, times: number): Promise<void> {
    for (let i = 0; i < times; i++) {
      const action = await this.act("list", path, (client) => client.list(path));
      if (i === times - 1) break;
      const retryAfter = Number(refusal(action.outcome, "PROPFIND")?.headers["retry-after"]);
      if (Number.isFinite(retryAfter)) await this.pass(retryAfter);
      else this.trouble(`listing ${i + 1} of ${times} gave no Retry-After to wait out`);
    }
  }

  async askAbout(path: string): Promise<void> {
    await this.act("stat", path, (client) => client.stat(path));
  }

  async read(path: string, range?: { offset: number; count: number }): Promise<void> {
    await this.act("read", path, (client) => client.read(path, range));
  }

  async write(path: string, text: string): Promise<void> {
    await this.act("write", path, (client) => client.write(path, new TextEncoder().encode(text)));
  }

  /**
   * Writes `text` to `path` while the Receive arm's clock moves on by `seconds`: it starts the
   * write, waits until the Drive's upload has started, moves the clock, then gives the write
   * SETTLE_MS to end. A write that does not end in that time is recorded as one that did not end.
   */
  async writeWhileTimePasses(path: string, text: string, seconds: number): Promise<void> {
    const serving = await this.ensureServing();
    const callsBefore = await this.calls(serving);
    const started = (calls?: CallCounts) => calls?.methods.uploadFromStream ?? 0;
    const writing = this.client(serving).write(path, new TextEncoder().encode(text));
    let ended = false;
    void writing.then(() => (ended = true));
    const uploading = await poll(async () => ended || started(await this.calls(serving)) > started(callsBefore), { withinMs: START_MS }).then(
      () => true,
      () => false,
    );
    if (!uploading) this.trouble(`the upload of ${path} did not start in ${START_MS / 1000} s`);
    await this.pass(seconds);
    const outcome = await settled(path, writing);
    this.actions.push({ kind: "write", path, outcome, callsBefore, callsAfter: await this.calls(serving) });
  }

  /**
   * Writes `waitingText` to `waitingPath` and waits until the serve has asked the Drive for its
   * uploader; then writes `text` to `path` and waits until that upload has started. It moves the
   * Drive's clock on by `seconds`, then gives both writes SETTLE_MS to end, and records them in
   * that order.
   */
  async writeBehindWhileTimePasses(waitingPath: string, waitingText: string, path: string, text: string, seconds: number): Promise<void> {
    const serving = await this.ensureServing();
    const callsBefore = await this.calls(serving);
    const count = (method: string) => (calls?: CallCounts) => calls?.methods[method] ?? 0;
    const start = async (target: string, content: string, method: string, what: string) => {
      const before = await this.calls(serving);
      const writing = this.client(serving).write(target, new TextEncoder().encode(content));
      let ended = false;
      void writing.then(() => (ended = true));
      const reached = await poll(async () => ended || count(method)(await this.calls(serving)) > count(method)(before), { withinMs: START_MS }).then(
        () => true,
        () => false,
      );
      if (!reached) this.trouble(`the upload of ${target} did not ${what} in ${START_MS / 1000} s`);
      return { writing };
    };
    const { writing: waiting } = await start(waitingPath, waitingText, "getFileUploader", "ask for an uploader");
    const { writing } = await start(path, text, "uploadFromStream", "start");
    await this.pass(seconds);
    const [waitingOutcome, outcome] = await Promise.all([settled(waitingPath, waiting), settled(path, writing)]);
    const callsAfter = await this.calls(serving);
    this.actions.push({ kind: "write", path: waitingPath, outcome: waitingOutcome, callsBefore, callsAfter });
    this.actions.push({ kind: "write", path, outcome, callsBefore, callsAfter });
  }

  /**
   * Writes `text` to `path`, waits until the serve has asked the Drive for an uploader, lets
   * `seconds` pass on the Drive's clock, then waits for the write to end.
   */
  async writeWhileWaitingToStart(path: string, text: string, seconds: number): Promise<void> {
    const serving = await this.ensureServing();
    const callsBefore = await this.calls(serving);
    const asked = (calls?: CallCounts) => calls?.methods.getFileUploader ?? 0;
    const writing = this.client(serving).write(path, new TextEncoder().encode(text));
    let ended = false;
    void writing.then(() => (ended = true));
    const waiting = await poll(async () => ended || asked(await this.calls(serving)) > asked(callsBefore), { withinMs: START_MS }).then(
      () => true,
      () => false,
    );
    if (!waiting) this.trouble(`the upload of ${path} did not ask for an uploader in ${START_MS / 1000} s`);
    await this.pass(seconds);
    const outcome = await settled(path, writing);
    this.actions.push({ kind: "write", path, outcome, callsBefore, callsAfter: await this.calls(serving) });
  }

  async deleteFile(path: string): Promise<void> {
    await this.act("delete", path, (client) => client.deleteFile(path));
  }

  async makeFolder(path: string): Promise<void> {
    await this.act("make folder", path, (client) => client.makeFolder(path));
  }

  async removeFolder(path: string): Promise<void> {
    await this.act("remove folder", path, (client) => client.removeFolder(path));
  }

  async move(from: string, to: string): Promise<void> {
    await this.act("move", from, (client) => client.move(from, to));
  }

  async askWholeTree(path: string): Promise<void> {
    const serving = await this.ensureServing();
    const callsBefore = await this.calls(serving);
    const answer = await propfindWholeTree(serving.url, path, serving.credential);
    this.wholeTree = { answer, callsBefore, callsAfter: await this.calls(serving) };
  }

  /** Sends a `PROPFIND` with `Depth: 0` on the folder `path` (`""` for the served root) `times` times. */
  async askFolderProperties(path: string, times = 1): Promise<void> {
    const serving = await this.ensureServing();
    for (let i = 0; i < times; i++) this.folderProperties.push({ path, answer: await propfindFolder(serving.url, path, serving.credential) });
  }

  async moveOverwriting(from: string, to: string): Promise<void> {
    const serving = await this.ensureServing();
    this.overwritingMove = { from, to, answer: await moveOverwriting(serving.url, from, to, serving.credential) };
  }

  actionsOf(kind: ActionKind): Action[] {
    return this.actions.filter((action) => action.kind === kind);
  }

  // --- the Receive arm, as the rest of the world ---------------------------------

  /** Moves the Receive arm's clock on. */
  async pass(seconds: number): Promise<void> {
    const control = (await this.ensureServing()).control;
    if (control) await this.attempt(`moving the clock on ${seconds} s`, () => control.advanceClock(seconds));
    else this.trouble(`no control channel to move the clock on ${seconds} s`);
  }

  async expireAccessToken(): Promise<void> {
    const control = (await this.ensureServing()).control;
    if (control) await this.attempt("expiring the access token", () => control.expireAccessToken());
    else this.trouble("no control channel to expire the access token");
  }

  async anotherClientAdds(path: string, text: string): Promise<void> {
    const control = (await this.serving()).control;
    if (control) await this.attempt(`adding ${path} as another client`, () => control.addFile(path, text));
    else this.trouble(`no control channel to add ${path}`);
  }

  /**
   * Uploads a new revision of the file at `path`, as another device that edits it does: its upload
   * claims the time of the edit, which falls in a later second than the time the file had.
   */
  async anotherClientReplaces(path: string, text: string): Promise<void> {
    const control = (await this.serving()).control;
    if (!control) return this.trouble(`no control channel to replace ${path}`);
    await this.attempt(`replacing ${path} as another client`, async () => {
      const node = await control.node(path);
      if (node.type !== "file") throw new Error(`${path} is a ${node.type}, not a file`);
      const before = Date.parse(node.claimedModificationTime ?? node.modified);
      return control.addFile(path, text, new Date(Math.max(Date.now(), before + 1000)));
    });
  }

  async anotherClientRenames(path: string, name: string): Promise<void> {
    const control = (await this.serving()).control;
    if (control) await this.attempt(`renaming ${path} to ${name} as another client`, () => control.rename(path, name));
    else this.trouble(`no control channel to rename ${path}`);
  }

  async anotherClientMoves(path: string, folder: string): Promise<void> {
    const control = (await this.serving()).control;
    if (control) await this.attempt(`moving ${path} to ${folder} as another client`, () => control.move(path, folder));
    else this.trouble(`no control channel to move ${path}`);
  }

  async anotherClientTrashes(path: string): Promise<void> {
    const control = (await this.ensureServing()).control;
    if (control) await this.attempt(`trashing ${path} as another client`, () => control.trash(path));
    else this.trouble(`no control channel to trash ${path}`);
  }

  /** Polls the event scheduler the serve asked the Drive for, `times` times. */
  async readEvents(times = 1): Promise<void> {
    const serving = await this.serving();
    const control = serving.control;
    for (let i = 0; i < times; i++) {
      const callsBefore = await this.calls(serving);
      const fired = control ? await this.attempt("polling the event scheduler", () => control.fireEvents()) : undefined;
      if (!control) this.trouble("no control channel to poll the event scheduler");
      this.eventReads.push({ scopes: fired?.scopes, callsBefore, callsAfter: await this.calls(serving) });
    }
  }

  private async calls(serving: Serving): Promise<CallCounts | undefined> {
    return serving.control ? quietly(() => serving.control!.calls()) : undefined;
  }

  /** The control channel of the process that runs the Receive arm now: the mount's, else the serve's. */
  get control(): Control | undefined {
    return this.mount?.control ?? this.serve?.control;
  }

  /**
   * Polls `check` on the control channel until it passes or `ms` pass. Returns undefined when it
   * passed, else why the last check failed.
   */
  async settle(check: (control: Control) => Promise<string | undefined>, ms = SETTLE_MS): Promise<string | undefined> {
    const control = this.control;
    if (!control) return `no process printed a control channel to read the Drive through.\n${this.whatHappened()}`;
    const attempt = async (): Promise<string | undefined> => {
      try {
        return await check(control);
      } catch (error: unknown) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    // The first check runs on its own, so a bound of 0 still checks once.
    let failure = await attempt();
    if (failure !== undefined && ms > 0) await poll(async () => (failure = await attempt()) === undefined, { withinMs: ms });
    return failure === undefined ? undefined : `${failure}\n${this.whatHappened()}`;
  }

  // --- the mount ------------------------------------------------------------------

  async ensureMounted(port?: number): Promise<Serving & { mountpoint: string }> {
    await this.arrange();
    if (!this.mounted) this.trouble("no Given said the user mounts the Drive, yet a step used the mount point");
    if (this.mount?.process.running) return this.mount;
    const mountpoint = await this.prepareMountFolder();
    const dead = this.deadMounts ?? [];
    const running = this.start([
      "mount",
      mountpoint,
      "--port",
      String(port ?? ANY_PORT),
      "--state-dir",
      this.dirs.state,
      "--fake-drive",
      this.dirs.drive,
      ...(this.dirCacheTime === undefined ? [] : [DIR_CACHE_TIME_FLAG, this.dirCacheTime]),
      ...this.logLevelArgs(),
    ], this.logLevelVariable === undefined ? {} : { [LOG_LEVEL_VARIABLE]: this.logLevelVariable });
    const mount: Serving & { mountpoint: string } = { process: running, url: NOWHERE, mountpoint };
    if (this.mount) this.endedMounts.push(this.mount);
    this.mount = mount;
    const mounted = () => mountIds(mountpoint).some((id) => !dead.includes(id));
    // The mount says where its serve listens before rclone mounts, so both are waited for.
    const said = () => ownUrl(running, MOUNTING_LINE, this.hidesInfo()) !== undefined;
    if (!(await running.waitFor(() => this.watchReadiness(mount, mounted()) && said(), MOUNT_MS))) {
      this.trouble(`nothing was mounted at ${mountpoint}, or the mount did not say where it listens, within ${MOUNT_MS / 1000} s: ${running.describe()}`);
    }
    // The kernel makes a FUSE mount's root owned by uid 0 until something stats it. In a user
    // namespace that does not map uid 0, as CI's job runs in, a write in the root, such as
    // removing a folder there, is then refused with EACCES (#302). A user who opens the folder
    // stats it, so the suite does too.
    const statted = await statMounted(mountpoint);
    if (statted.exitCode !== 0) this.trouble(`the mount point could not be statted after the mount showed (${statted.command}): exited ${statted.exitCode}${statted.timedOut ? ", timed out" : ""}\n${statted.stderr}`.trimEnd());
    mount.url = ownUrl(running, MOUNTING_LINE, this.hidesInfo()) ?? NOWHERE;
    mount.control = Control.fromOutput(running.output);
    await this.setFaults(mount);
    return mount;
  }

  /**
   * Notes the first line the starting mount printed that says it is mounted at the folder, with
   * whether the folder is mounted now. Gives `mounted` back, so it can be a waitFor's check.
   */
  private watchReadiness(mount: Serving & { mountpoint: string }, mounted: boolean): boolean {
    if (!this.readiness.line && mountedLines(mount.process.output, mount.mountpoint).length > 0) this.readiness.line = { mounted };
    return mounted;
  }

  /**
   * Starts the mount and waits until it says it is ready: a line that says it is mounted at the
   * folder.
   */
  async startMount(): Promise<void> {
    const mount = await this.ensureMounted();
    const dead = this.deadMounts ?? [];
    const said = () => this.readiness.line !== undefined;
    const ready = await mount.process.waitFor(
      () => (this.watchReadiness(mount, mountIds(mount.mountpoint).some((id) => !dead.includes(id))), said()),
      MOUNT_MS,
    );
    if (!ready) this.trouble(`the mount did not say it was ready within ${MOUNT_MS / 1000} s: ${mount.process.describe()}`);
  }

  /**
   * Kills the mount and every process it started with SIGKILL, as a service manager kills a
   * service's processes, so nothing unmounts and nothing flushes.
   */
  async killMountAndItsProcesses(): Promise<void> {
    const mount = this.mount;
    const pid = mount?.process.pid;
    if (!mount || pid === undefined) {
      this.trouble("there was no running mount to kill");
      return;
    }
    for (const { pid: each } of processTree(pid).reverse()) {
      try {
        process.kill(each, "SIGKILL");
      } catch {
        // It ended on its own already.
      }
    }
    await mount.process.ended;
    // The killed mount stays in the mount table. Clearing it here keeps the next start's wait
    // simple: Linux reuses mount ids, so a new mount can carry the dead one's id.
    const cleared = await unmount(mount.mountpoint);
    if (cleared.exitCode !== 0) this.trouble(`the killed mount could not be cleared (${cleared.command}): ${cleared.stderr}`);
  }

  /**
   * Starts the mount again after it ended: on the port the last one had, or on another free one.
   * Only the same port is named to the binary: our own mount held it last, so no other scenario
   * races for it.
   */
  async mountAgain(port: "same" | "another"): Promise<void> {
    const last = this.mount;
    if (!last || last.process.running) {
      this.trouble("there was no ended mount to start again");
      return;
    }
    const lastPort = Number(new URL(last.url).port);
    const mount = await this.ensureMounted(port === "same" ? lastPort : undefined);
    if (port === "another" && Number(new URL(mount.url).port) === lastPort) {
      this.trouble(`the system gave the mount the port the last one had, ${lastPort}, not another`);
    }
  }

  /** Stops the mount as a service manager stops it (SIGTERM), and waits for it to end. */
  async stopMount(): Promise<void> {
    const mount = this.mount;
    if (!mount) {
      this.trouble("there was no mount to stop");
      return;
    }
    this.mountedBeforeStop = isMounted(mount.mountpoint);
    await mount.process.stop();
  }

  /** Makes the folder the user mounts the Drive at as the Givens arranged it, once, and gives its path. */
  private async prepareMountFolder(): Promise<string> {
    const mountpoint = this.dirs.mountpoint;
    if (this.deadMounts) return mountpoint;
    this.deadMounts = [];
    const folder = this.mountFolder;
    if (folder.kind === "missing") return mountpoint;
    mkdirSync(mountpoint, { recursive: true });
    if (folder.kind === "holds") writeFileSync(join(mountpoint, folder.file), "");
    if (folder.kind === "left mounted") {
      const left = await leaveKilledMount(mountpoint);
      if ("failure" in left) this.trouble(`the folder could not be left mounted by a killed mount: ${left.failure}`);
      else this.deadMounts = left.ids;
    }
    return mountpoint;
  }

  /** Runs `mount` on the arranged folder until it ends on its own, and records what the folder held after. */
  async mountAtFolder(): Promise<void> {
    await this.arrange();
    const mountpoint = await this.prepareMountFolder();
    const answer = this.runBinary(["mount", mountpoint, "--port", String(ANY_PORT), "--state-dir", this.dirs.state, "--fake-drive", this.dirs.drive]);
    let folderAfter: string[] | undefined;
    try {
      folderAfter = readdirSync(mountpoint);
    } catch (error: unknown) {
      this.trouble(`the folder could not be listed after the mount: ${String(error)}`);
    }
    this.mountRun = { answer, folderAfter };
  }

  async readMountedFile(path: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    const file = await readMounted(join(mountpoint, path));
    const folder = await listMounted(join(mountpoint, parentOf(path)));
    this.mountedRead = { file, folder };
  }

  async listMountedFolder(path: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedListings.push({ path, outcome: await listMounted(join(mountpoint, path)) });
  }

  async askMountedFreeSpace(): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedFreeSpace = await freeSpaceMounted(mountpoint);
  }

  async writeMountedFile(path: string, text: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedWrite = await writeMounted(join(mountpoint, path), new TextEncoder().encode(text));
  }

  async deleteMountedFile(path: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedChanges.push({ what: `deleting the mounted file ${path}`, outcome: await removeMounted(join(mountpoint, path)) });
  }

  async deleteMountedFolder(path: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedChanges.push({ what: `deleting the mounted folder ${path} and everything in it`, outcome: await removeTreeMounted(join(mountpoint, path)) });
  }

  async moveMounted(from: string, to: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedChanges.push({ what: `moving the mounted ${from} to ${to}`, outcome: await moveMounted(join(mountpoint, from), join(mountpoint, to)) });
  }

  async makeMountedFolder(path: string): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedChanges.push({ what: `making the mounted folder ${path}`, outcome: await makeFolderMounted(join(mountpoint, path)) });
  }

  async truncateMountedFile(path: string, size: number): Promise<void> {
    const { mountpoint } = await this.ensureMounted();
    this.mountedChanges.push({ what: `truncating the mounted file ${path} to ${size} bytes`, outcome: await truncateMounted(join(mountpoint, path), size) });
  }

  /**
   * Waits until the mount's serve has refused the upload of `path` twice, so the mount has tried
   * it again during the rate-limit pause, records the Drive's calls then, and moves the Drive's
   * clock on by `seconds`, the length of the pause.
   */
  async retryMountedUploadThroughPause(path: string, seconds: number): Promise<void> {
    const mount = await this.ensureMounted();
    const refusals = () => refusedPuts(mount.process.output, path);
    const retried = await poll(() => refusals() >= 2, { withinMs: MOUNT_MS }).then(
      () => true,
      () => false,
    );
    if (!retried) this.trouble(`the mount did not try the upload of ${path} again within ${MOUNT_MS / 1000} s; the serve refused it ${refusals()} time(s)`);
    this.pausedUpload = { path, refusals: refusals(), callsAtEnd: await this.calls(mount) };
    const control = mount.control;
    if (control) await this.attempt(`moving the clock on ${seconds} s`, () => control.advanceClock(seconds));
    else this.trouble(`no control channel to move the clock on ${seconds} s`);
  }

  /**
   * Deletes the mounted file `path`, then lists the mounted `folder` at once, before the serve
   * sends the trash of `path`, so the rate limit a Given aimed at that listing starts the pause
   * while the delete still waits. It records in `pausedTrash` whether the rate limit was met and
   * how many trashes had reached the Drive by then: had the trash of `path` reached it, the scenario
   * would test no trash sent in the pause. A Then claims both.
   */
  async deleteMountedFileThenListFolder(path: string, folder: string): Promise<void> {
    const mount = await this.ensureMounted();
    const deleted = await removeMounted(join(mount.mountpoint, path));
    this.mountedChanges.push({ what: `deleting the mounted file ${path}`, outcome: deleted });
    const paused: NonNullable<DriveWorld["pausedTrash"]> = { path, deleted };
    this.pausedTrash = paused;
    const listing = listMounted(join(mount.mountpoint, folder));
    const control = mount.control;
    if (control) {
      const rateLimited = async () => !(await control.pendingFaults()).some((fault) => fault.kind === "rate-limited" && fault.path === folder);
      paused.rateLimitMet = await poll(rateLimited, { withinMs: SETTLE_MS }).then(
        () => true,
        () => false,
      );
      const calls = await this.calls(mount);
      paused.trashedBeforePause = calls ? (calls.methods.trashNodes ?? 0) : undefined;
    } else this.trouble("no control channel to see the rate limit of the listing met");
    this.mountedListings.push({ path: folder, outcome: await listing });
  }

  /**
   * Waits until the mount's serve has sent the trash of `path` and says the trash did not happen,
   * in a line of its own that names the path, then moves the Drive's clock on by `seconds`, the
   * length of the pause. The pause holds the trash back without a call to the Drive, so the log is
   * the one place that shows it was sent. It records in `pausedTrash` whether the serve said so.
   */
  async waitForTrashSentThroughPause(path: string, seconds: number): Promise<void> {
    const mount = await this.ensureMounted();
    const named = `/${path}`;
    const said = () =>
      mount.process.output.split("\n").some((line) => /^[a-z]+: /.test(line) && line.includes(named) && line.includes("trash"));
    const sent = await mount.process.waitFor(said, SETTLE_MS);
    if (this.pausedTrash?.path === path) this.pausedTrash.sent = sent;
    const control = mount.control;
    if (control) await this.attempt(`moving the clock on ${seconds} s`, () => control.advanceClock(seconds));
    else this.trouble(`no control channel to move the clock on ${seconds} s`);
  }

  /** Moves the clock of the running mount's Receive arm on by `seconds`. */
  async passOnMount(seconds: number): Promise<void> {
    const control = (await this.ensureMounted()).control;
    if (control) await this.attempt(`moving the mount's clock on ${seconds} s`, () => control.advanceClock(seconds));
    else this.trouble(`no control channel to move the mount's clock on ${seconds} s`);
  }

  /**
   * Empties the folder rclone keeps the mount's files in, as a new machine or a cleared cache has
   * it, so the next mount reads each file from the Drive. The mount must have ended first.
   */
  emptyMountCache(): void {
    const cache = join(this.dirs.home.home, ".cache", "rclone");
    if (!existsSync(join(cache, "vfs"))) {
      this.trouble(`the mount left no file cache at ${cache}`);
      return;
    }
    rmSync(cache, { recursive: true });
  }

  /** Waits up to `ms` for the Drive to pass `check`, as a user waits for a change to sync; a Drive that never passes it is trouble. */
  async waitForDrive(what: string, check: (control: Control) => Promise<string | undefined>, ms: number): Promise<void> {
    await this.serving();
    if ((await this.settle(check, ms)) !== undefined) this.trouble(`the Drive did not show ${what} within ${ms / 1000} s`);
  }

  /**
   * Waits up to SETTLE_MS for a trash of `path` to meet the fault a Given aimed at it. The serve
   * may send a delete to the Drive at once or hold it a while first, so this waits on the Drive's
   * side, not for a fixed delay.
   */
  async waitForTrashToReachDrive(path: string): Promise<void> {
    await this.serving();
    const met = await this.settle(async (control) => {
      const waiting = (await control.pendingFaults()).some((fault) => fault.operation === "trashNodes" && fault.path === path);
      return waiting ? `no trash of "${path}" reached the Drive` : undefined;
    });
    if (met !== undefined) this.trouble(`no trash of "${path}" reached the Drive within ${SETTLE_MS / 1000} s`);
  }

  // --- other programs on the same machine -------------------------------------------

  /** A web page that reached the serve's port under a name of its own, by DNS rebinding. */
  async listAsForeignSite(path: string): Promise<void> {
    const serving = await this.ensureServing();
    await this.sendLocal(serving, "a web page at evil.example", path, `evil.example:${new URL(serving.url).port}`);
  }

  /** A program that lists `path` at the mount's port without the mount's credential. */
  async listAtMountWithoutCredential(path: string): Promise<void> {
    const mount = await this.ensureMounted();
    await this.sendLocal(mount, "a program without the mount's credential", path, new URL(mount.url).host);
  }

  /** A program that lists `path` at the serve's port without the serve's credential. */
  async listAtServeWithoutCredential(path: string): Promise<void> {
    const serving = await this.ensureServing();
    await this.sendLocal(serving, "a program without the serve's credential", path, new URL(serving.url).host);
  }

  /** A program that lists `path` at the serve's port with a credential that is not the serve's. */
  async listAtServeWithWrongCredential(path: string): Promise<void> {
    const serving = await this.ensureServing();
    const wrong = `Bearer ${randomBytes(32).toString("hex")}`;
    await this.sendLocal(serving, "a program with a wrong credential", path, new URL(serving.url).host, wrong);
  }

  private async sendLocal(serving: Serving, who: string, path: string, host: string, authorization?: string): Promise<void> {
    const callsBefore = await this.calls(serving);
    const answer = await rawRequest(serving.url, { method: "PROPFIND", path, host, authorization });
    this.localRequests.push({ who, path, answer, callsBefore, callsAfter: await this.calls(serving) });
  }

  /** A program that reads the mount's processes from the process table, as `ps` does. */
  async readMountProcesses(): Promise<void> {
    const mount = await this.ensureMounted();
    const pid = mount.process.pid;
    if (pid === undefined) {
      this.trouble("the mount has no process id to read");
      return;
    }
    this.mountProcesses = processTree(pid);
  }

  /** A program that reads which addresses the serve's port listens on, as `ss -ltn` does. */
  async readServeListeningAddresses(): Promise<void> {
    const serve = await this.ensureServing();
    this.serveListensOn = listeningAddresses(Number(new URL(serve.url).port));
  }

  // --- the record -----------------------------------------------------------------

  trouble(text: string): void {
    this.troubles.push(text);
  }

  private async attempt<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (error: unknown) {
      this.trouble(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Everything the scenario did, for a Then's failure message. */
  whatHappened(): string {
    const lines: string[] = ["What happened:"];
    if (this.setupSignIn) lines.push(`  signing in: ${this.setupSignIn.describe()}`);
    for (const signIn of this.signIns) lines.push(`  signing in: ${signIn.describe()}`);
    if (this.refusingServe) lines.push(`  the serve that had the session refused: ${this.refusingServe.describe()}`);
    if (this.signInAttempt) lines.push(`  trying to sign in: ${this.signInAttempt.describe()}`);
    if (this.startedSignIn) lines.push(`  starting to sign in: ${this.startedSignIn.describe()}`);
    if (this.serve) lines.push(`  the serve: ${this.serve.process.describe()}`);
    if (this.secondServe) lines.push(`  the second serve: ${this.secondServe.describe()}`);
    for (const ended of this.endedMounts) lines.push(`  an earlier mount: ${ended.process.describe()}`);
    if (this.mount) lines.push(`  the mount: ${this.mount.process.describe()}`);
    if (this.mountRun) lines.push(indent(`mounting: exited ${this.mountRun.answer.exitCode}\n${this.mountRun.answer.stdout}${this.mountRun.answer.stderr}`.trimEnd()));
    for (const { what, outcome } of this.mountedChanges) lines.push(indent(`${what} (${outcome.command}): exited ${outcome.exitCode}${outcome.timedOut ? ", timed out" : ""}\n${outcome.stderr}`.trimEnd()));
    for (const { path, outcome } of this.mountedListings) lines.push(indent(`listing the mounted folder ${path} (${outcome.command}): exited ${outcome.exitCode}\n${new TextDecoder().decode(outcome.stdout)}${outcome.stderr}`.trimEnd()));
    if (this.migration) lines.push(indent(`migrating the node keys under ${this.migration.path}: exited ${this.migration.answer.exitCode}\n${this.migration.answer.stdout}${this.migration.answer.stderr}`.trimEnd()));
    for (const action of this.actions) lines.push(indent(`${action.kind} ${action.path}: ${describeOutcome(action.outcome)}`));
    if (this.overwritingMove) {
      const { from, to, answer } = this.overwritingMove;
      lines.push(indent(`MOVE ${from} onto ${to}, Overwrite: T: ${answer.status ?? `no answer (${answer.error})`}\n${answer.body}`.trimEnd()));
    }
    for (const { path, answer } of this.folderProperties.slice(-1)) {
      lines.push(indent(`PROPFIND /${path}, Depth: 0 (the last of ${this.folderProperties.length}): ${answer.status ?? `no answer (${answer.error})`}\n${answer.body}`.trimEnd()));
    }
    if (this.mountedFreeSpace) {
      const outcome = this.mountedFreeSpace;
      lines.push(indent(`${outcome.command}: exited ${outcome.exitCode}${outcome.timedOut ? ", timed out" : ""}\n${new TextDecoder().decode(outcome.stdout)}${outcome.stderr}`.trimEnd()));
    }
    if (this.serveListensOn) lines.push(`  the serve's port listened on: ${this.serveListensOn.join(", ") || "nothing"}`);
    for (const request of this.localRequests) lines.push(indent(`${request.who} listed ${request.path}:\n${request.answer.text}`.trimEnd()));
    for (const trouble of this.troubles) lines.push(`  trouble: ${trouble}`);
    return lines.join("\n");
  }

  /** Stops every process the scenario started, unmounts, and removes the scenario's directories. */
  async cleanUp(): Promise<void> {
    await Promise.all(this.processes.map((running) => running.stop()));
    if (!this.scratch) return;
    const { root, mountpoint } = this.scratch;
    if (this.removedState !== undefined) closeSync(this.removedState);
    if (isMounted(mountpoint)) await unmount(mountpoint);
    // Never remove through a mount that is still there.
    if (isMounted(mountpoint)) {
      console.error(`${mountpoint} is still mounted; ${root} is left in place`);
      return;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

setWorldConstructor(DriveWorld);

After(async function (this: DriveWorld) {
  await this.cleanUp();
});

/**
 * Gives the write of `path` SETTLE_MS to end, else records it as one that did not end. Clears the
 * timer once the race settles, so a write that ends in time holds no process open after cucumber.
 */
function settled(path: string, writing: Promise<Outcome>): Promise<Outcome> {
  const limit = `${SETTLE_MS / 1000} s after the clock moved`;
  const unended: Outcome = { command: `writing ${path}`, exitCode: -1, stdout: new Uint8Array(), stderr: `the write did not end ${limit}`, exchanges: [], timedOut: true, limit };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Outcome>((resolve) => (timer = setTimeout(() => resolve(unended), SETTLE_MS)));
  return Promise.race([writing, late]).finally(() => clearTimeout(timer));
}

/** Runs `fn`, and gives undefined rather than its error. */
async function quietly<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

/**
 * The URL `running` itself listens at, on the loopback address the scenario's clients use (a
 * serve on "0.0.0.0" listens there too). The port comes from `line` in its output. When
 * `hidesInfo`, the log level hides that line, so it is the one TCP port its own processes listen
 * on besides the control channel it printed, which prints at every level.
 */
function ownUrl(running: Running, line: RegExp, hidesInfo: boolean): string | undefined {
  const match = line.exec(running.output);
  let port = match ? Number(new URL(match[1]!).port) : undefined;
  const control = CONTROL_LINE.exec(running.output);
  if (port === undefined && hidesInfo && control && running.pid !== undefined) {
    const controlPort = Number(new URL(control[1]!).port);
    const ports = listeningPorts(processTree(running.pid).map(({ pid }) => pid)).filter((each) => each !== controlPort);
    if (ports.length === 1) port = ports[0];
  }
  return port === undefined ? undefined : `http://127.0.0.1:${port}/`;
}

/**
 * Waits until `running` itself says the URL it listens at (see ownUrl), and that URL answers
 * HTTP. Gives the URL, or undefined when that did not happen within `ms`.
 */
async function listening(running: Running, line: RegExp, hidesInfo: boolean, ms: number): Promise<string | undefined> {
  let url: string | undefined;
  const ready = await running.waitFor(async () => {
    url = ownUrl(running, line, hidesInfo);
    return url !== undefined && (await answersHttp(url));
  }, ms);
  return ready ? url : undefined;
}

/** How many times the serve's log in `output` says it answered a `PUT` of `path` with 503. */
function refusedPuts(output: string, path: string): number {
  const said = `PUT /${path.split("/").map(encodeURIComponent).join("/")} -> 503 `;
  return output.split("\n").filter((line) => line.includes(said)).length;
}

/** The lines of `output` that say the mount is mounted at `mountpoint`, in any case. */
export function mountedLines(output: string, mountpoint: string): string[] {
  const said = `mounted at ${mountpoint}`.toLowerCase();
  return output.split("\n").filter((line) => line.toLowerCase().includes(said));
}
