/** Worker result validation and the current page's in-memory solve cache. */
import { defaultFilters, AXES, costLevel, member, axisOpen, eligibleWeapons, sequenceLevels, shownWeapons, refineLevels, shownExtraLevels, bestKey, picksKey } from "../solve/solver.js";
import type { Pick, Member, Filters, TeamCost, ScopedCompare, Solved } from "../solve/solver.js";
import { teamAt } from "../resonators/teams.js";
import { TUNE_BREAK_ENEMY } from "../resonators/tunebreak.js";
import { bestPicks, picksCache, filters, TEAMS } from "./model.js";

/** The filter state a `bestKey()` was made under, read back off the key. */
function filtersOfKey(key: string, members: Member[]): Filters {
  const [, cost, bits] = key.split("|");
  const f = defaultFilters();
  f.cost = cost as TeamCost;
  (bits ?? "").split(",").forEach((entry, i) => {
    const m = members[i];
    if (!m) return;
    const [head, scoped] = entry.split(":");
    // the member's own Matrix bit leads their entry, the six axis bits follow
    const b = head!.startsWith("m") ? head!.slice(1) : head!;
    if (head!.startsWith("m")) f.matrix.push(m.loadout.resonator.name);
    AXES.forEach((a, k) => { if (b[k] === "1") f[a].push(m.loadout.resonator.name); });
    for (const s of (scoped ?? "").split(";").filter(Boolean)) {
      const [on, value, axis] = s.split("~") as [ScopedCompare["on"], string, ScopedCompare["axis"]];
      f.scoped.push({ resonator: m.loadout.resonator.name, on, value, axis });
    }
  });
  return f;
}
function picksFit(key: string, picks: Pick[]): boolean {
  const team = teamAt(key.split("|")[0]!);
  if (!team) return false;
  // a pick the team no longer meets the prerequisite of is stale too (`EchoLoadout.requires()`)
  const roster = team.loadouts.map((l) => l.resonator);
  return picks.length === team.loadouts.length && picks.every((p, i) => {
    const l = team.loadouts[i]!;
    return p.weapon < l.weapons.length && p.refine < (l.refinements[p.weapon]?.length ?? 0) &&
      !!l.echoLoadouts[p.echo]?.fits(roster) && p.mainstat < l.mainstats.length && l.fits(p.echo, p.mainstat)
      && p.sequence >= l.minSequence;
  });
}
/** Whether no pick sits above the chain level its key's cost can give that member (held grant or an
 *  S6-only build's floor): a pick carried over from a team now at another slot (a Rover's S6) does. */
function levelsFit(key: string, picks: Pick[]): boolean {
  const [slot, cost] = key.split("|");
  const team = teamAt(slot!);
  return !!team && picks.every((p, i) => {
    const l = team.loadouts[i]!;
    return p.sequence <= Math.max(costLevel(member(l, team.mdps[i]!), cost as TeamCost, true) ?? 0, l.minSequence);
  });
}
/** Whether a solve's scores name this team: every slot one of its members (or the tune break),
 *  every main DPS among them. A solve saved before teams were added names whoever sat there then. */
function namesFit(key: string, solved: Solved): boolean {
  const team = teamAt(key.split("|")[0]!);
  if (!team) return false;
  // a solve that threw names nobody: nothing to check it against
  if (solved.scores.some((s) => s.error !== undefined)) return true;
  const members = team.loadouts.map((l, i) => member(l, team.mdps[i]!));
  const names = new Set([...members.map((m) => m.name), TUNE_BREAK_ENEMY.name]);
  const dps = members.filter((m) => m.mainDps).map((m) => m.name);
  return solved.scores.every((s) => s.bySlot.every(([n]) => names.has(n)) &&
    dps.every((d) => s.bySlot.some(([n]) => n === d)));
}
/** Does a worker solve fit this build: every
 *  pick indexes inside its loadout, every score names this team, and the rows carry exactly the
 *  sequence x rank cross `sequenceLevels()`/`refineLevels()` open now. */
export function solveFits(key: string, solved: Solved, f?: Filters): boolean {
  const team = teamAt(key.split("|")[0]!);
  if (!team) return false;
  // a team the solver dropped (an orSupport()-added one short on ER) is saved empty, and stands as solved
  if (!solved.picks.length && !solved.rows.length) return true;
  const members = team.loadouts.map((l, i) => member(l, team.mdps[i]!));
  f ??= filtersOfKey(key, members);
  if (!picksFit(key, solved.picks) || !solved.rows.every((r) => picksFit(key, r)) ||
    !(solved.hidden ?? []).every((r) => picksFit(key, r))) return false;
  if (!levelsFit(key, solved.picks) || !namesFit(key, solved)) return false;
  // a solve that threw is one row on the cost's own build, whatever the compares open
  if (solved.scores.some((s) => s.error !== undefined)) return true;
  const expected = members.reduce((n, m, i) => {
    const pairs = new Set<string>();
    const weapons = axisOpen(m, f, "weapons") ? eligibleWeapons(m, f) : [solved.picks[i]!.weapon];
    const levels = axisOpen(m, f, "sequences") ? sequenceLevels(m, f) : [solved.picks[i]!.sequence];
    for (const sequence of levels) for (const weapon of [...weapons, ...shownWeapons(m, f, weapons)]) {
      for (const refine of refineLevels(m, f, { ...solved.picks[i]!, weapon, sequence },
        weapons.includes(weapon))) pairs.add(`${sequence}.${refine}`);
    }
    if (!axisOpen(m, f, "sequences")) for (const [, refine, sequence] of shownExtraLevels(m, f, solved.picks[i]!
      .sequence)) pairs.add(`${sequence}.${refine}`);
    return n * pairs.size;
  }, 1);
  const patterns = new Set(solved.rows.map((r) => r.map((p) => `${p.sequence}.${p.refine}`).join(".")));
  return patterns.size === expected;
}
export function storeSolved(teamKey: string, solved: Solved, f: Filters = filters): void {
  bestPicks.set(bestKey(teamKey, TEAMS[teamKey]!, f), solved);
  // a solve that threw has no best build: kept as one, its picks would be handed back as known and skip the
  // search that throws, and the team would read as solved
  if (solved.scores.some((s) => s.error !== undefined)) picksCache.delete(picksKey(teamKey, TEAMS[teamKey]!, f));
  else picksCache.set(picksKey(teamKey, TEAMS[teamKey]!, f), solved.picks);
}
