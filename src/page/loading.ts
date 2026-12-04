/**
 * What both pages that solve share: the loading overlay and its bar, the pass that solves the teams
 * a page needs, and the one-team solve a pick menu asks for out of sight.
 */
import { fmt } from "./display.js";
import { hasBuild, bestKey } from "../solve/solver.js";
import type { Member, Filters } from "../solve/solver.js";
import { TEAMS, bestPicks, estimatedRowCount } from "./model.js";
import { paint, solveAll } from "./pool.js";
import { lift } from "./layer.js";

/* ---------------------------------------------------------------------------------- overlay */

export const overlay = document.getElementById("loading")!;
const overlayStatus = overlay.querySelector<HTMLElement>(".status-text")!;
const overlayCount = overlay.querySelector<HTMLElement>(".progress-count")!;
const overlayFill = overlay.querySelector<HTMLElement>(".progress-fill")!;
const overlayTrack = overlay.querySelector<HTMLElement>(".progress-track")!;
overlayStatus.setAttribute("role", "status");
overlayTrack.setAttribute("role", "progressbar");
/** The error box's help line (each page's html), kept for the team page's box under its tables. */
const errorHelp = overlay.querySelector(".error-help")?.outerHTML ?? "";

/** A phase with real work behind it (`now`) puts the overlay up at once; a render-only change
 *  waits 100ms so a quick redraw doesn't flash it. */
let overlayTimer: ReturnType<typeof setTimeout> | undefined;
export function overlayPhase(text: string, now = false): void {
  barReset();
  overlayStatus.textContent = text;
  overlayTrack.setAttribute("aria-label", text);
  if (!overlay.hidden) return;
  if (now) { clearTimeout(overlayTimer); overlayTimer = undefined; overlay.hidden = false; return; }
  if (overlayTimer === undefined) overlayTimer = setTimeout(() => {
    overlayTimer = undefined;
    overlay.hidden = false;
  }, 100);
}
/** Put a phase up and let the browser actually draw it: `overlayPhase()` only sets the flag, and a
 *  phase that blocks the thread on the next line never gives the 100ms timer a frame to fire in —
 *  which is why a long render used to run behind a page that simply froze. `rows` is how much work
 *  is coming: a redraw small enough to be over before the overlay would have shown keeps the
 *  delayed form and doesn't flash — a render ran ~60ms at 700 rows (Oct 2026), so ~1000 is 100ms. */
const OVERLAY_ROWS = 1_000;
export async function overlayNow(text: string, rows = Infinity): Promise<void> {
  overlayPhase(text, rows >= OVERLAY_ROWS);
  await paint();
}

/** Whether a redraw mid-load should wait: a press still down, whose click it would land between (the
 *  row under it replaced), or a menu or panel open that it would take down. */
let pressing = false;
addEventListener("pointerdown", () => { pressing = true; }, true);
addEventListener("pointerup", () => { pressing = false; }, true);
addEventListener("pointercancel", () => { pressing = false; }, true);
export const redrawWaits = (): boolean => pressing || !!document.querySelector("body > .pop, .ctxmenu, .pickbox");

/** The overlay down, unless an error is up on it: that stays, the page loading on and usable behind. */
export function overlayHide(): void {
  stopBarTimer();
  clearTimeout(overlayTimer);
  overlayTimer = undefined;
  if (overlay.querySelector<HTMLElement>(".loading-error")?.hidden === false) return;
  overlay.hidden = true;
}

/** Each team whose solve threw here is reported once per solve key. */
const reported = new Set<string>();
function reportErrored(inPlay: [string, Member[]][], f: Filters): void {
  for (const [key, members] of inPlay) {
    const bk = bestKey(key, members, f);
    const error = bestPicks.get(bk)?.scores.find((s) => s.error !== undefined)?.error;
    if (error === undefined || reported.has(bk)) continue;
    reported.add(bk);
    showError(`${members.map((m) => m.name).join(" / ")}: ${error}`);
  }
}

/** Anything that goes wrong lands in the one box on the loading screen — the same box the boot
 *  handlers in index.html write to, and the overlay comes back up around it. The page underneath
 *  is left as it was: a second copy of the error drawn behind the blur said nothing the box in
 *  front of it did not. */
export function showError(err: unknown): void {
  stopBarTimer();
  console.error(err);
  errorText += `${errorText ? "\n\n" : ""}${err instanceof Error ? err.stack ?? err.message : String(err)}`;
  // a team already on screen takes it in a box of its own under its tables instead (`syncPageError`)
  if (document.querySelector(".rtables")) {
    syncPageError();
    return;
  }
  const box = overlay.querySelector<HTMLElement>(".loading-error");
  if (!box) return;
  box.hidden = false;
  (box.querySelector(".error-text") ?? box).textContent = errorText;
  // out of the comparison page's search column, whose sticky aside would stack it under the page
  lift(overlay);
  clearTimeout(overlayTimer);
  overlayTimer = undefined;
  overlay.hidden = false;
}
let errorText = "";
// one nothing caught, over a team on screen, goes there too: team.html's own handler leaves it be
addEventListener("error", (e) => {
  if (document.querySelector(".rtables")) showError(e.error ?? e.message);
});
addEventListener("unhandledrejection", (e) => {
  if (document.querySelector(".rtables")) showError(e.reason);
});

/** The team page's errors, under its tables and as wide as them: put back after every redraw (detail.ts). */
export function syncPageError(): void {
  const tables = document.querySelector<HTMLElement>(".rtables");
  if (!tables || !errorText) return;
  let box = tables.querySelector<HTMLElement>(":scope > .pageerror");
  if (!box) {
    box = tables.appendChild(document.createElement("pre"));
    box.className = "loading-error pageerror";
    box.innerHTML = `${errorHelp}<span class="error-text"></span>`;
  }
  box.querySelector(".error-text")!.textContent = errorText;
}

/** A stage reports actual rows or estimated row-equivalents, never an uncounted stage's rate. */
type ProgressUnit = "rows" | "estimated rows";
const rateFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
let barTimer: ReturnType<typeof setInterval> | undefined;
let bar: { initial: number; done: number; total: number; unit: ProgressUnit; started: number } | undefined;

function stopBarTimer(): void {
  clearInterval(barTimer);
  barTimer = undefined;
}

export function barReset(): void {
  stopBarTimer();
  bar = undefined;
  overlayFill.style.width = "0%";
  overlayCount.textContent = "";
  overlayCount.removeAttribute("title");
  overlayTrack.removeAttribute("aria-valuenow");
  overlayTrack.removeAttribute("aria-valuemax");
  overlayTrack.removeAttribute("aria-valuetext");
}

function renderBar(): void {
  if (!bar) return;
  const { initial, done, total, unit, started } = bar;
  const elapsed = performance.now() - started;
  // Average for this stage, excluding cached rows. Wait out the first burst.
  const perSecond = elapsed > 0 ? (done - initial) * 1000 / elapsed : 0;
  const rate = elapsed < 500 || perSecond <= 0 ? ""
    : perSecond < 0.01 ? `<${rateFormat.format(0.01)}` : rateFormat.format(perSecond);
  const count = `${fmt(done)} / ${fmt(total)}`;
  const short = unit === "rows" ? "rows" : "est. rows";
  overlayFill.style.width = `${done / total * 100}%`;
  overlayCount.textContent = `${count} ${short} · ${rate || "—"} ${short}/s`;
  overlayTrack.setAttribute("aria-valuenow", String(done));
  const spokenRate = rate.startsWith("<") ? `less than ${rate.slice(1)}` : rate;
  const spoken = rate ? `${spokenRate} ${unit} per second on average` : "rate not measured yet";
  overlayTrack.setAttribute("aria-valuetext", `${fmt(done)} of ${fmt(total)} ${unit}, ${spoken}`);
}

export function barStart(initial: number, total: number, unit: ProgressUnit): void {
  barReset();
  if (!Number.isFinite(total) || total <= 0 || initial >= total) return;
  bar = { initial, done: initial, total, unit, started: performance.now() };
  overlayTrack.setAttribute("aria-valuemax", String(total));
  overlayCount.title = "Average processing rate for this stage (excludes cached rows)";
  renderBar();
  // Many worker messages can arrive together. Keep DOM and time reads off their path.
  barTimer = setInterval(renderBar, 250);
}

export function barProgress(done: number): void {
  if (!bar || done <= bar.done) return;
  bar.done = Math.min(done, bar.total);
  if (bar.done === bar.total) {
    stopBarTimer();
    renderBar();
  }
}

let duration: HTMLElement | undefined;
let solvedMs = 0;

/** One page pass can solve more than one batch; show their combined time, not cached work. */
export function resetSolveTime(): void {
  solvedMs = 0;
  if (duration) duration.hidden = true;
}

export function recordSolveTime(started: number): void {
  solvedMs += performance.now() - started;
  if (!duration) {
    duration = document.createElement("output");
    duration.className = "solve-duration";
    document.body.append(duration);
  }
  duration.textContent = `Solved in ${(solvedMs / 1000).toFixed(1)} s`;
  duration.hidden = false;
}

/** Solve every team in play whose answer isn't in hand — the bar counts forecast rows for solves,
 *  and `runMissing()` counts actual rows. Stops where a newer pass has started. Every
 *  team in play whose solve threw, saved or new, has its error put up (`reportErrored`).
 *  @returns whether anything was solved. */
export async function ensureBestPicks(inPlay: [string, Member[]][], f: Filters,
    stale: () => boolean): Promise<boolean> {
  const started = performance.now();
  const solved = await solveMissing(inPlay, f, stale);
  if (!stale()) {
    reportErrored(inPlay, f);
    if (solved && overlay.querySelector<HTMLElement>(".loading-error")?.hidden !== false) recordSolveTime(started);
  }
  return solved;
}

async function solveMissing(inPlay: [string, Member[]][], f: Filters, stale: () => boolean): Promise<boolean> {
  if (stale()) return false;
  const teams = inPlay.filter(([key, members]) => !bestPicks.has(bestKey(key, members, f)));
  if (!teams.length) return false;

  // a role with no weapon it may hold, or no chain level its rotation covers, has no build, and
  // its teams drop out; the heaviest teams (most rows to open) go first so the pool's tail isn't
  // one worker on a 5x team
  const budget = new Map<Member[], number>();
  const solvable = teams.filter(([, members]) => {
    if (!members.every((m) => hasBuild(m, f))) return false;
    budget.set(members, estimatedRowCount(members, f));
    return true;
  }).sort((a, b) => budget.get(b[1])! - budget.get(a[1])!);
  if (!solvable.length) return false;

  const total = solvable.reduce((n, [, members]) => n + budget.get(members)!, 0);
  const oneRowEach = solvable.every(([, members]) => budget.get(members) === 1);
  await overlayNow("Running Calculations...");
  if (stale()) return false;
  barStart(0, total, oneRowEach ? "rows" : "estimated rows");
  let done = 0;
  // the bar is the newest pass's alone: an older one's teams finishing behind it move nothing
  const progress = (): void => {
    if (!stale()) barProgress(done);
  };

  // A team's own share of the bar, filled in as its solve reports how far in it is — one team with
  // every axis compared is the whole phase, and without this the bar sits at zero for all of it.
  // Counted per team so a report can only ever move that team's own part forward.
  const counted = new Map<Member[], number>();
  const share = (members: Member[], part: number): void => {
    const rows = budget.get(members)!;
    const at = part >= 1 ? rows : Math.min(rows - 1, Math.round(rows * part));
    const was = counted.get(members) ?? 0;
    if (at <= was) return;
    counted.set(members, at);
    done += at - was;
    progress();
  };

  await solveAll(solvable, f, share);
  if (stale()) return false;
  await paint();
  return true;
}

/** One team solved under `f` with no overlay and no redraw — what an open pick menu reads its Compare
 *  figures off (pickmenu.ts). */
export async function solveQuiet(teamKey: string, f: Filters, track = false): Promise<void> {
  const members = TEAMS[teamKey]!;
  if (bestPicks.has(bestKey(teamKey, members, f)) || !members.every((m) => hasBuild(m, f))) return;
  const started = track ? performance.now() : 0;
  await solveAll([[teamKey, members]], f, () => {});
  const solved = bestPicks.get(bestKey(teamKey, members, f));
  if (track && solved?.rows.length && !solved.scores.some((s) => s.error !== undefined)) recordSolveTime(started);
}

