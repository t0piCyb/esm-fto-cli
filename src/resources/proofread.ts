import { writeFileSync } from "fs";
import { Command } from "commander";
import pc from "picocolors";
import { client, seg } from "../lib/client.js";
import { globalFlags } from "../lib/config.js";
import { CliError, handleError } from "../lib/errors.js";
import { readInput, writeOutput } from "../lib/io.js";
import { log } from "../lib/logger.js";
import { output } from "../lib/output.js";

/**
 * AI proofreading of reviewed subtitles, many at once: start, follow, read the
 * reports, record the decisions, save to Drive. Each command runs one tool of
 * the FTO registry (`POST /api/v1/tools/<name>`).
 */

const STATES = ["queued", "reading", "to_decide", "to_apply", "done", "failed", "cancelled"] as const;
type State = (typeof STATES)[number];

const CATEGORIES = [
  "spelling",
  "grammar",
  "punctuation",
  "missing_word",
  "meaning",
  "terminology",
  "consistency",
] as const;

type Correction = {
  id: string;
  subtitle: number;
  startTime: string;
  category: string;
  source: string;
  before: string;
  after: string;
  reason: string;
  decision: "PENDING" | "ACCEPTED" | "EDITED" | "REJECTED";
  finalText: string | null;
};

type Item = {
  id: string;
  label: string;
  language: string;
  state: State;
  translationStatus: string;
  progress: number;
  error: string | null;
  counts: { total: number; pending: number; accepted: number; edited: number; rejected: number };
  reportUrl: string | null;
  corrections?: Correction[];
  markdown?: string;
};

type Done = {
  id: string;
  label: string;
  language: string;
  result: "done" | "would_do" | "skipped";
  detail: string | null;
};

type List = { totals: Partial<Record<State, number>>; items: Item[]; skipped: Done[] };
type BatchResult = { dryRun: boolean; done: number; wouldDo: number; skipped: number; items: Done[] };

type ScopeOptions = { session?: string; lang?: string };

/** One line of the decisions file: what `corrections -o` writes and `decide -f` reads. */
type DecisionLine = {
  correction: string;
  decision: string;
  text?: string;
};

const POLL_MS = 10_000;
const APPLY_CHUNK = 10;
const DECIDE_CHUNK = 500;

const run = <T>(tool: string, input: Record<string, unknown>) => client.post<T>(`/tools/${seg(tool)}`, input);

const scopeOf = (ids: string[], opts: ScopeOptions) => ({
  ids: ids.length > 0 ? ids : undefined,
  session: opts.session,
  language: opts.lang,
});

const requireScope = (ids: string[], opts: ScopeOptions) => {
  if (ids.length > 0 && (opts.session || opts.lang)) {
    throw new CliError(2, "Pass translation ids, or --session / --lang, not both");
  }
  if (ids.length === 0 && !opts.session && !opts.lang) {
    throw new CliError(2, "Pass translation ids, or --session and/or --lang", "Example: --session q1.c2 --lang fr");
  }
  return scopeOf(ids, opts);
};

const oneOf = (allowed: readonly string[], name: string) => (values: string[] | undefined) => {
  const list = values?.flatMap((v) => v.split(",")).map((v) => v.trim().toLowerCase().replaceAll("-", "_")).filter(Boolean);
  const unknown = list?.find((v) => !allowed.includes(v));
  if (unknown) throw new CliError(2, `Unknown ${name} "${unknown}"`, `Use: ${allowed.join(", ")}`);
  return list?.length ? list : undefined;
};
const parseStates = oneOf(STATES, "state");
const parseCategories = oneOf(CATEGORIES, "category");

const chunks = <T>(list: T[], size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

const totalsLine = (totals: List["totals"]) =>
  STATES.filter((s) => totals[s])
    .map((s) => `${s.replace("_", " ")} ${totals[s]}`)
    .join(" · ") || "nothing";

const listRow = (item: Item) => ({
  video: item.label,
  lang: item.language,
  state: item.state.replace("_", " ") + (item.state === "reading" ? ` ${item.progress}%` : ""),
  corrections: item.counts.total,
  "to decide": item.counts.pending,
  accepted: item.counts.accepted + item.counts.edited,
  refused: item.counts.rejected,
  note: item.error ?? "",
  id: item.id,
});

const doneRow = (item: Done) => ({
  video: item.label,
  lang: item.language,
  result: item.result.replace("_", " "),
  detail: item.detail ?? "",
  id: item.id,
});

/** What is counted: videos in one language, not corrections. */
const count = (n: number) => `${n} translation${n === 1 ? "" : "s"}`;

/** Table, then one line: what was done, what was left and why is in the table. */
const printResult = (result: BatchResult, verb: string, nothing: string) => {
  if (globalFlags.json) return output(result);
  if (result.items.length === 0) return log.info(nothing);
  output(result.items.map(doneRow));
  const left = result.skipped > 0 ? `, ${result.skipped} left as they are` : "";
  if (result.dryRun) log.info(`${count(result.wouldDo)} would be ${verb}${left} (dry run, nothing changed)`);
  else if (result.skipped > 0) log.warn(`${count(result.done)} ${verb}${left}`);
  else log.success(`${count(result.done)} ${verb}`);
};

const printList = (list: List) => {
  if (globalFlags.json) return output(list);
  if (list.items.length === 0 && list.skipped.length === 0) return log.info("No proofreading there");
  if (list.items.length > 0) output(list.items.map(listRow));
  for (const s of list.skipped) log.warn(`${s.label}: ${s.detail ?? ""}`);
  log.info(totalsLine(list.totals));
};

const waitForReports = async (scope: ReturnType<typeof scopeOf>, timeoutMs: number) => {
  const started = Date.now();
  let last = "";
  for (;;) {
    const list = await run<List>("list_subtitle_proofreads", scope);
    const line = totalsLine(list.totals);
    if (line !== last) {
      log.info(`${pc.dim(new Date().toLocaleTimeString())} ${line}`);
      last = line;
    }
    if (!list.items.some((i) => i.state === "queued" || i.state === "reading")) return list;
    if (Date.now() - started > timeoutMs) {
      throw new CliError(
        1,
        `Still reading after ${Math.round(timeoutMs / 60_000)} min`,
        "It goes on without you: esm-fto-cli proofread list",
      );
    }
    await Bun.sleep(POLL_MS);
  }
};

const finishWait = (list: List) => {
  printList(list);
  const failed = list.items.filter((i) => i.state === "failed");
  if (failed.length > 0) throw new CliError(1, `${failed.length} proofreading(s) failed`, "Start them again later");
};

const minutes = (value: string) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new CliError(2, `--timeout must be a number of minutes, got "${value}"`);
  return n * 60_000;
};

/** A subcommand on ids, or on a session and/or a language. */
const scoped = (name: string, description: string) =>
  proofreadResource
    .command(name)
    .description(description)
    .argument("[ids...]", "Translation ids (else use --session / --lang)")
    .option("--session <code>", "Quarter, class or session: q1, q1.c2, q1.c2.s3")
    .option("--lang <code>", "Only this language (fr, fra, French)");

export const proofreadResource = new Command("proofread")
  .description("AI proofreading of reviewed subtitles, one or many at once: start, read the reports, decide, save to Drive")
  .addHelpText(
    "after",
    `
States: queued -> reading -> to_decide -> to_apply -> done (or failed, cancelled)

The AI only proposes corrections; a person accepts or refuses each one.
Saving to Drive is never an approval.

  esm-fto-cli proofread start --session q1.c2 --lang fr --dry-run
  esm-fto-cli proofread start --session q1.c2 --lang fr --wait
  esm-fto-cli proofread report --session q1.c2 --lang fr -o report.md
  esm-fto-cli proofread corrections --session q1.c2 --lang fr -o decisions.json
      (set each "decision" to accepted, rejected or edited + "text")
  esm-fto-cli proofread decide -f decisions.json
  esm-fto-cli proofread accept --session q1.c2 --lang fr --category spelling
  esm-fto-cli proofread apply --session q1.c2 --lang fr`,
  );

scoped(
  "start",
  "Have AI proofread them: the ids given, or in a session and/or language the subtitles a person reviewed and nobody approved yet. They wait in line and are read a few at a time",
)
  .option("--approved", "With --session / --lang: also the ones already approved or published")
  .option("--dry-run", "Only list what would be proofread")
  .option("--wait", "Wait until every report is ready (exit 1 if one failed)")
  .option("--timeout <minutes>", "With --wait: give up waiting after this long", "180")
  .action(
    async (
      ids: string[],
      opts: ScopeOptions & { approved?: boolean; dryRun?: boolean; wait?: boolean; timeout: string },
    ) => {
      try {
        const timeoutMs = minutes(opts.timeout);
        const result = await run<BatchResult>("start_subtitle_proofreads", {
          ...requireScope(ids, opts),
          approved: opts.approved === true,
          dryRun: opts.dryRun === true,
        });
        const started = result.items.filter((i) => i.result === "done").map((i) => i.id);
        const wait = Boolean(opts.wait) && started.length > 0;
        // With --json, one answer only: the reports when it waits for them
        if (!wait || !globalFlags.json) printResult(result, "in line", "No reviewed subtitles to proofread there");
        if (wait) finishWait(await waitForReports(scopeOf(started, {}), timeoutMs));
      } catch (err) {
        handleError(err, globalFlags.json);
      }
    },
  );

scoped("list", "State of the proofreadings: the ids, a session and/or language, or every one still open")
  .alias("status")
  .option("--state <states...>", `Only these: ${STATES.join(", ")}`)
  .action(async (ids: string[], opts: ScopeOptions & { state?: string[] }) => {
    try {
      printList(
        await run<List>("list_subtitle_proofreads", { ...scopeOf(ids, opts), states: parseStates(opts.state) }),
      );
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

scoped("wait", "Wait until none is in line or being read (exit 1 if one failed)")
  .option("--timeout <minutes>", "Give up waiting after this long", "180")
  .action(async (ids: string[], opts: ScopeOptions & { timeout: string }) => {
    try {
      finishWait(await waitForReports(scopeOf(ids, opts), minutes(opts.timeout)));
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

scoped("report", "The reports as Markdown, one after the other")
  .option("-o, --output <file>", "Write to a file instead of stdout")
  .action(async (ids: string[], opts: ScopeOptions & { output?: string }) => {
    try {
      const list = await run<List>("list_subtitle_proofreads", { ...requireScope(ids, opts), markdown: true });
      if (globalFlags.json) return output(list);
      const reports = list.items.flatMap((i) => i.markdown ?? []);
      for (const s of list.skipped) log.warn(`${s.label}: ${s.detail ?? ""}`);
      if (reports.length === 0) throw new CliError(2, "No report there yet", "See: esm-fto-cli proofread list");
      writeOutput(reports.join("\n---\n\n"), opts.output);
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

scoped("corrections", "The corrections still to decide, with their ids; -o writes the file `decide` reads")
  .option("--all", "Also the ones already decided and saved")
  .option("-o, --output <file>", "Write a decisions file (JSON)")
  .action(async (ids: string[], opts: ScopeOptions & { all?: boolean; output?: string }) => {
    try {
      const list = await run<List>("list_subtitle_proofreads", {
        ...scopeOf(ids, opts),
        states: opts.all ? ["to_decide", "to_apply", "done"] : ["to_decide"],
        corrections: true,
      });
      const lines = list.items.flatMap((item) =>
        (item.corrections ?? [])
          .filter((c) => opts.all || c.decision === "PENDING")
          .map((c) => ({
            correction: c.id,
            video: item.label,
            language: item.language,
            subtitle: c.subtitle,
            time: c.startTime,
            category: c.category,
            english: c.source,
            before: c.before,
            after: c.after,
            reason: c.reason,
            decision: c.decision.toLowerCase(),
            text: c.finalText ?? "",
          })),
      );
      if (opts.output) {
        writeFileSync(opts.output, `${JSON.stringify(lines, null, 2)}\n`);
        log.success(`${lines.length} correction(s) saved to ${opts.output}`);
        log.info(`Set each "decision" to accepted, rejected or edited (with "text"), then: proofread decide -f ${opts.output}`);
        return;
      }
      if (globalFlags.json) return output(lines);
      if (lines.length === 0) return log.info("No correction to decide there");
      for (const line of lines) {
        console.log(
          `${pc.bold(`${line.video} ${line.language}`)} ${pc.dim(`#${line.subtitle} ${line.time} ${line.category}`)} ${pc.cyan(line.correction)}`,
        );
        console.log(`  ${pc.red(`- ${line.before}`)}\n  ${pc.green(`+ ${line.text || line.after}`)}`);
        if (line.reason) console.log(`  ${pc.dim(line.reason)}`);
        if (line.decision !== "pending") console.log(`  ${line.decision}`);
      }
      log.info(`\n${lines.length} correction(s)`);
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

/** accept / refuse / reset: the same decision for a whole scope. */
const decideAll = (
  name: string,
  decision: "accepted" | "rejected" | "pending",
  words: { description: string; done: string; nothing: string },
) =>
  scoped(name, words.description)
    .option("--category <names...>", `Only these corrections: ${CATEGORIES.join(", ")}`)
    .option("--correction <ids...>", "These corrections instead (ids from `proofread corrections`)")
    .option("--dry-run", "Only list what would be decided")
    .action(
      async (
        ids: string[],
        opts: ScopeOptions & { category?: string[]; correction?: string[]; dryRun?: boolean },
      ) => {
        try {
          const dryRun = opts.dryRun === true;
          if (opts.correction && (ids.length > 0 || opts.session || opts.lang || opts.category)) {
            throw new CliError(2, "--correction goes alone: it already names the corrections");
          }
          const input = opts.correction
            ? { decisions: opts.correction.map((correction) => ({ correction, decision })), dryRun }
            : { ...requireScope(ids, opts), decision, categories: parseCategories(opts.category), dryRun };
          printResult(await run<BatchResult>("decide_subtitle_proofreads", input), words.done, words.nothing);
        } catch (err) {
          handleError(err, globalFlags.json);
        }
      },
    );

decideAll("accept", "accepted", {
  description: "Accept every correction not decided yet (or only --category / --correction)",
  done: "accepted",
  nothing: "No correction to decide there",
});
decideAll("refuse", "rejected", {
  description: "Refuse every correction not decided yet: the subtitles keep their text",
  done: "refused",
  nothing: "No correction to decide there",
}).alias("reject");
decideAll("reset", "pending", {
  description: "Undo the decisions not saved to Drive yet",
  done: "reset",
  nothing: "No decision to undo there",
});

proofreadResource
  .command("edit")
  .description("Accept one correction with your own text")
  .argument("<correction>", "Correction id (from `proofread corrections`)")
  .argument("<text>", "The whole subtitle as it must be")
  .action(async (correction: string, text: string) => {
    try {
      const result = await run<BatchResult>("decide_subtitle_proofreads", {
        decisions: [{ correction, decision: "edited", text }],
      });
      printResult(result, "edited", "Nothing edited");
      if (result.done === 0) process.exitCode = 1;
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

const parseDecisions = (content: string): DecisionLine[] => {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    throw new CliError(2, "The decisions file is not valid JSON", "Write one with: proofread corrections -o decisions.json");
  }
  if (!Array.isArray(data)) throw new CliError(2, "The decisions file must be a JSON list");
  return data.map((line: Partial<DecisionLine>, i) => {
    const decision = String(line.decision ?? "pending").toLowerCase();
    const where = `Line ${i + 1} of the list`;
    if (!line.correction) throw new CliError(2, `${where}: no "correction" id`);
    if (!["accepted", "rejected", "edited", "pending"].includes(decision)) {
      throw new CliError(2, `${where}: unknown decision "${decision}"`, "Use: accepted, rejected, edited or pending");
    }
    if (decision === "edited" && !line.text?.trim()) throw new CliError(2, `${where}: edited needs a "text"`);
    return { correction: line.correction, decision, ...(decision === "edited" && { text: line.text }) };
  });
};

proofreadResource
  .command("decide")
  .description("Record the decisions of a file written by `proofread corrections -o` (the ones left pending are ignored)")
  .requiredOption("-f, --file <file>", "Decisions file (JSON), - for stdin")
  .option("--dry-run", "Only check the file and list what would be decided")
  .action(async (opts: { file: string; dryRun?: boolean }) => {
    try {
      const lines = parseDecisions(await readInput(opts.file));
      const decisions = lines.filter((l) => l.decision !== "pending");
      if (decisions.length === 0) throw new CliError(2, "Every correction of the file is still pending");
      const results: BatchResult[] = [];
      for (const part of chunks(decisions, DECIDE_CHUNK)) {
        results.push(
          await run<BatchResult>("decide_subtitle_proofreads", { decisions: part, dryRun: opts.dryRun === true }),
        );
      }
      printResult(merge(results), "decided", "Nothing to decide");
      if (lines.length > decisions.length) log.info(`${lines.length - decisions.length} still pending in the file`);
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

const merge = (results: BatchResult[]): BatchResult => ({
  dryRun: results.some((r) => r.dryRun),
  done: results.reduce((n, r) => n + r.done, 0),
  wouldDo: results.reduce((n, r) => n + r.wouldDo, 0),
  skipped: results.reduce((n, r) => n + r.skipped, 0),
  items: results.flatMap((r) => r.items),
});

scoped("apply", "Save to Drive the proofreadings whose corrections are all decided (not an approval)")
  .alias("save")
  .option("--dry-run", "Only list what would be saved")
  .action(async (ids: string[], opts: ScopeOptions & { dryRun?: boolean }) => {
    try {
      const plan = await run<BatchResult>("apply_subtitle_proofreads", { ...requireScope(ids, opts), dryRun: true });
      const nothing = "No proofreading to save there";
      if (opts.dryRun) return printResult(plan, "saved", nothing);

      // A few at a time: each is read and written in Drive
      const ready = plan.items.filter((i) => i.result === "would_do").map((i) => i.id);
      const left = plan.items.filter((i) => i.result === "skipped");
      const results: BatchResult[] = [{ dryRun: false, done: 0, wouldDo: 0, skipped: left.length, items: left }];
      let tried = 0;
      for (const part of chunks(ready, APPLY_CHUNK)) {
        results.push(await run<BatchResult>("apply_subtitle_proofreads", { ids: part }));
        tried += part.length;
        if (ready.length > APPLY_CHUNK) log.info(pc.dim(`${tried}/${ready.length}`));
      }
      printResult(merge(results), "saved to Drive", nothing);
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });

scoped("cancel", "Stop the ones in line or being read: the subtitles were not changed")
  .option("--dry-run", "Only list what would be stopped")
  .action(async (ids: string[], opts: ScopeOptions & { dryRun?: boolean }) => {
    try {
      printResult(
        await run<BatchResult>("cancel_subtitle_proofreads", {
          ...requireScope(ids, opts),
          dryRun: opts.dryRun === true,
        }),
        "stopped",
        "No proofreading is running there",
      );
    } catch (err) {
      handleError(err, globalFlags.json);
    }
  });
