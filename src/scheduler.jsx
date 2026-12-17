import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Plus, Trash2, Calendar, Settings, Download, Upload, X, Truck, Undo2, Redo2, TrendingUp, GripVertical } from "lucide-react";
import "./storage.js"; // installs window.storage backed by Supabase
import {
  cloneJSON, mergeCounts, mergeStageCounts, mergeLWW, mergeSet3,
  mergeByDateStage, mergeAppendOnlyList, mergeDrawerBatches,
} from "./floorMerge.js";

// Read-only mode: append ?readonly=1 to the URL to disable all edits.
const IS_READONLY = typeof window !== "undefined"
  && new URLSearchParams(window.location.search).get("readonly") === "1";

// Workshop floor board: a wall-mounted touchscreen view reached with
// ?board=1 on the same URL, same pattern as ?readonly=1. No router here — it
// isn't worth adding one for a second view.
const IS_BOARD = typeof window !== "undefined"
  && new URLSearchParams(window.location.search).get("board") === "1";

// ============================================================
// EVIE WILLOW WORKSHOP SCHEDULER
// ============================================================
// Models the workshop pipeline: Machining -> Bench -> Finishing
// -> Delivery -> Worktop Template -> Worktop Install -> Install
// Uses constraint-based forward scheduling with capacity smoothing
// to detect "bunching" of big jobs.
// ============================================================

// --- Cabinet types and bench rates (cabinets per day) ---
const CABINET_TYPES = {
  painted_shaker: { label: "Painted Shaker", rate: 9, color: "#c9a961" },
  beaded_shaker:  { label: "Beaded Shaker",  rate: 6, color: "#a67c52" },
  oak_shaker:     { label: "Oak Shaker",     rate: 5, color: "#8b6f3f" },
  fluted_reeded:  { label: "Fluted/Reeded",  rate: 4, color: "#6b4f2a" },
  bandsawn_oak:   { label: "Bandsawn Oak",   rate: 6, color: "#7a5c34" },
  fenix:          { label: "Fenix",          rate: 7, color: "#5f6b6d" },
};

const STAGE_COLORS = {
  machining:      "#8a9670",  // soft sage
  bench:          "#6e8794",  // muted slate-blue
  finishing:      "#c9a961",  // honey
  reassembly:     "#9c8aaa",  // muted lavender
  install:        "#b88a5c",  // warm tan (overridden by fitter)
  template:       "#9e7a5a",  // warm taupe
  worktop_install:"#a5614f",  // soft terracotta
  final_survey:   "#c89060",  // soft amber
  buffer:         "#a8a094",  // warm grey
};

const STAGE_LABELS = {
  machining:      "Machining",
  bench:          "Bench",
  finishing:      "Finishing",
  reassembly:     "Re-assembly",
  install:        "Cabinet Install (incl. delivery)",
  template:       "Worktop Template",
  worktop_install:"Worktop Install",
  final_survey:   "Final Survey Reminder",
  buffer:         "Buffer / Hold",
};

// Stages the Gantt can drag (change start date) and resize (change duration).
// Drag writes dateField, resize writes daysField — both opt-in overrides on
// the job, empty/0 meaning "auto". One generic pair of Gantt callbacks
// (onStageDrag/onStageResize/onStageReset) looks stage behavior up here
// instead of branching on hardcoded stage names.
// usedField only applies to the three stages that actually run on the
// fractional-day bench/finishing model (machining and install use whole-day
// math, no half-day start position to speak of).
const DRAGGABLE_STAGES = {
  machining:  { dateField: "machiningOverride",  daysField: "machiningDaysOverride" },
  bench:      { dateField: "benchOverride",      daysField: "benchDaysOverride", usedField: "benchOverrideUsed" },
  finishing:  { dateField: "finishingOverride",  daysField: "finishingDaysOverride", usedField: "finishingOverrideUsed" },
  reassembly: { dateField: "reassemblyOverride", daysField: "reassemblyDaysOverride", usedField: "reassemblyOverrideUsed" },
  install:    { dateField: "installOverride",    daysField: "installDaysOverride" },
};

// When a bar drag moves one production stage, which OTHER stages should
// follow it (their own date pin cleared so they re-chain naturally off the
// new position, via the same conveyor-belt relationships auto jobs already
// use)? Only lists directions the auto logic actually supports — bench is
// the anchor everything else derives from (machining ends right before it
// starts, finishing starts 1 day after it starts), and reassembly derives
// from finishing the same way. The reverse isn't true (bench doesn't derive
// from machining, nothing derives from reassembly), so those cascade to
// nothing — clearing an unrelated stage's pin there would just reset it to
// some other independent position, not make it "follow" the drag. Install
// is never included: it's the customer commitment, set manually, separately.
const STAGE_CASCADE = {
  machining: [],
  bench: ["machining", "finishing", "reassembly"],
  finishing: ["reassembly"],
  reassembly: [],
  install: [],
};

// The job-field changes for "this stage now starts on isoDate" — shared by a
// Gantt bar drag and by typing the date into the job editor, so both do exactly
// the same thing (pin the stage, let the stages that follow it re-chain).
function stageDatePatch(stage, isoDate, usedFraction) {
  const cfg = DRAGGABLE_STAGES[stage];
  const patch = { [cfg.dateField]: isoDate };
  if (cfg.usedField) patch[cfg.usedField] = usedFraction || 0;
  (STAGE_CASCADE[stage] || []).forEach(s => {
    const sCfg = DRAGGABLE_STAGES[s];
    patch[sCfg.dateField] = "";
    if (sCfg.usedField) patch[sCfg.usedField] = 0;
  });
  // Install has a second field: the date typed in the job editor is both the
  // pin and the target, so keep the target in step with where the bar went.
  if (stage === "install") patch.targetInstallWeek = isoDate;
  return patch;
}

// Steve and Thompson first (their order is the auto-assign preference), Luke
// joined to replace Chris. Chris stays in FITTER_CONFIG for historical installs only.
const FITTERS = ["Steve", "Thompson", "Luke"];
const NON_FITTERS = ["Callum"];

// First day a fitter is available. Before it they are treated as unavailable (the
// same way as a holiday), so a new starter can never be put on an install that
// already happened or falls before they join. Add new fitters here as they start.
const FITTER_START_DATES = { Luke: "2026-11-02" };

// settings.fitterHolidays plus a synthetic "not started yet" block per fitter in
// FITTER_START_DATES. Only ever used inside the scheduler — never saved, never
// shown in Settings. Ids start with "start_" so warnings can tell them apart.
function withFitterStarts(fitterHolidays) {
  const blocks = Object.entries(FITTER_START_DATES).map(([fitter, start]) => ({
    id: "start_" + fitter, fitter, start: "2000-01-01", end: fmtISO(addDays(parseISO(start), -1)), note: "not started yet",
  }));
  return [...(fitterHolidays || []), ...blocks];
}

// UK bank holidays for 2025-2027 (England & Wales). These are always respected
// by the scheduler. Users can add additional closures via Settings.
const UK_BANK_HOLIDAYS = [
  // 2025
  "2025-01-01", // New Year's Day
  "2025-04-18", // Good Friday
  "2025-04-21", // Easter Monday
  "2025-05-05", // Early May bank holiday
  "2025-05-26", // Spring bank holiday
  "2025-08-25", // Summer bank holiday
  "2025-12-25", // Christmas Day
  "2025-12-26", // Boxing Day
  // 2026
  "2026-01-01", // New Year's Day
  "2026-04-03", // Good Friday
  "2026-04-06", // Easter Monday
  "2026-05-04", // Early May bank holiday
  "2026-05-25", // Spring bank holiday
  "2026-08-31", // Summer bank holiday
  "2026-12-25", // Christmas Day
  "2026-12-28", // Boxing Day substitute (26th is Saturday)
  // 2027
  "2027-01-01", // New Year's Day
  "2027-03-26", // Good Friday
  "2027-03-29", // Easter Monday
  "2027-05-03", // Early May bank holiday
  "2027-05-31", // Spring bank holiday
  "2027-08-30", // Summer bank holiday
  "2027-12-27", // Christmas Day substitute (25th is Saturday)
  "2027-12-28", // Boxing Day substitute (26th is Sunday)
];

// Fitter-specific config: colour for install bars and role
const FITTER_CONFIG = {
  Steve:    { color: "#c97540", role: "lead",    canSolo: true,  order: 1 }, // warm orange
  Thompson: { color: "#c73838", role: "second",  canSolo: true,  order: 2 }, // proper red
  Chris:    { color: "#7a9eaa", role: "support", canSolo: false, order: 3 }, // soft slate-blue (left — NOT offered anywhere; kept only so installs he already did keep their colour/name)
  Luke:     { color: "#4f9a86", role: "fitter",  canSolo: true,  order: 4 }, // teal
};

// --- Date helpers ---
const MS_DAY = 86400000;
const fmtISO = (d) => {
  // Format as local-time YYYY-MM-DD. Using toISOString() would shift by timezone
  // offset, so during BST a local midnight May 4 would become "2026-05-03".
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};
const parseISO = (s) => { const d = new Date(s + "T00:00:00"); return d; };
const addDays = (d, n) => {
  // DST-safe: manipulate local date components rather than absolute ms offsets,
  // so crossing DST boundaries doesn't leave us at 23:00 or 01:00.
  const r = new Date(d.getTime());
  r.setDate(r.getDate() + n);
  return r;
};
// Calendar-day difference between two dates, DST-safe (rounds to nearest whole day)
const diffDays = (a, b) => Math.round((a - b) / MS_DAY);
const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;
const dayKey = (d) => fmtISO(d);

// The most recent Monday-6:30am checkpoint at or before `now` — the weekly
// gate for the floor board variance review. Monday itself before 6:30am
// still resolves to the PREVIOUS week's checkpoint, since that week's hasn't
// opened yet.
function mostRecentMondayGate(now) {
  const gate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 30, 0, 0);
  const dow = gate.getDay(); // 0 = Sun
  const daysSinceMonday = dow === 0 ? 6 : dow - 1;
  gate.setDate(gate.getDate() - daysSinceMonday);
  if (gate > now) gate.setDate(gate.getDate() - 7);
  return gate;
}

// Format a date as dd/mm/yy for UK display.
const fmtUK = (d) => {
  if (!d) return "";
  const date = (typeof d === "string") ? parseISO(d) : d;
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const yr = String(date.getFullYear()).slice(2);
  return `${day}/${month}/${yr}`;
};

// Skip weekends and bank holidays when advancing
function nextWorkingDay(d, holidays) {
  let cur = new Date(d.getTime());
  while (isWeekend(cur) || holidays.has(dayKey(cur))) {
    cur = addDays(cur, 1);
  }
  return cur;
}

function workingDaysBetween(start, end, holidays) {
  let count = 0;
  let cur = new Date(start.getTime());
  while (cur < end) {
    if (!isWeekend(cur) && !holidays.has(dayKey(cur))) count++;
    cur = addDays(cur, 1);
  }
  return count;
}

// Generate sequential working days starting from 'start', count of 'n'
function workingDaysSeq(start, n, holidays) {
  const out = [];
  let cur = nextWorkingDay(start, holidays);
  while (out.length < n) {
    out.push(new Date(cur.getTime()));
    cur = addDays(cur, 1);
    cur = nextWorkingDay(cur, holidays);
  }
  return out;
}

// FRACTIONAL-DAY MODEL
// Bench/finishing use continuous fractional-day precision. A position is
// { date: Date, used: number }, where `used` is how much of that day's
// capacity is already consumed (0 up to that day's capacity). A working day
// is Mon-Thu 07:00-16:30 less 1h of breaks = 8.5h ("1.0" of a day); Friday is
// 07:00-11:00 less the 10:00 break = 3.75h, i.e. a day with LESS capacity, not
// a day that gets truncated in half. This lets two different jobs share the
// same day at arbitrary fractions (4 oak cabinets at 0.8 of a day, then 2
// painted cabinets filling the remaining 0.2) instead of rounding a job up to
// the next half-day and leaving the remainder idle.
const FULL_DAY_HOURS = 8.5;
const FRIDAY_DAY_HOURS = 3.75;
const FRIDAY_DAY_FRACTION = FRIDAY_DAY_HOURS / FULL_DAY_HOURS;
const DAY_EPSILON = 1e-9;

// Core scheduling treats Friday as a HALF working day (matching the
// half-day-slot model this app used before the fractional rewrite), not
// Friday's real ~44% hours (fridayAwareCapacity below). Folding the real
// figure into month-spanning date math compounds across the backlog
// (settings.startDate deliberately sits far in the past) into large,
// disruptive drift versus the positions the workshop is used to seeing —
// this keeps core scheduling's calendar positions matching that history.
function dayCapacity(date) {
  return date.getDay() === 5 ? 0.5 : 1;
}

// Friday's REAL capacity (07:00-11:00 minus a break = 3.75 of an 8.5-hour
// day) — used only for the floor board's own day-by-day cabinet breakdown
// (cncQueueDayLayout/stageQueueDayLayout), never for the core scheduler's
// date math.
function fridayAwareCapacity(date) {
  return date.getDay() === 5 ? FRIDAY_DAY_FRACTION : 1;
}
// Floating point add/subtract of day-fractions (cabinets/rate) drifts over a
// long chain of jobs — round to a fixed precision after every arithmetic step
// so that drift can't accumulate into a wrong day.
function roundDay(x) {
  return Math.round(x * 1e9) / 1e9;
}

// Snap a position forward onto a valid working day, and roll over to the next
// working day if `used` has already reached (or exceeded) capacity there.
function normalizeToWorkingDay(slot, holidays) {
  let { date, used } = slot;
  const nwd = nextWorkingDay(date, holidays);
  if (dayKey(nwd) !== dayKey(date)) {
    date = nwd;
    used = 0;
  }
  if (used >= dayCapacity(date) - DAY_EPSILON) {
    date = nextWorkingDay(addDays(date, 1), holidays);
    used = 0;
  }
  return { date, used: roundDay(used) };
}

// Snap a position BACKWARD onto a valid working day — used when a desired
// "latest start" lands on a weekend/holiday, where moving earlier is always
// safe (never violates a deadline) but moving later would defeat the point.
function normalizeToWorkingDayBackward(slot, holidays) {
  let { date, used } = slot;
  while (isWeekend(date) || holidays.has(dayKey(date))) {
    date = addDays(date, -1);
    used = 0;
  }
  return { date, used: roundDay(Math.min(used, dayCapacity(date))) };
}

// Advance a fractional cursor forward by `daysToAdvance` days of work,
// skipping weekends/holidays and respecting Friday's reduced capacity.
function advanceFractionalDay(start, daysToAdvance, holidays) {
  let { date, used } = normalizeToWorkingDay(start, holidays);
  let remaining = daysToAdvance;
  while (remaining > DAY_EPSILON) {
    const cap = dayCapacity(date);
    const availableToday = cap - used;
    if (availableToday <= DAY_EPSILON) {
      date = nextWorkingDay(addDays(date, 1), holidays);
      used = 0;
      continue;
    }
    if (remaining <= availableToday + DAY_EPSILON) {
      used = roundDay(used + remaining);
      remaining = 0;
    } else {
      remaining = roundDay(remaining - availableToday);
      date = nextWorkingDay(addDays(date, 1), holidays);
      used = 0;
    }
  }
  return { date, used: roundDay(used) };
}

// Compute the fractional end position from a start, given a duration in days.
function endFromStart(start, days, holidays) {
  return advanceFractionalDay(start, days, holidays);
}

// Retreat a fractional cursor backward by `daysToRetreat` days of work. Exact
// inverse of advanceFractionalDay. Used to find the latest possible start for
// a duration that must END by a given point (just-in-time / backward scheduling).
function retreatFractionalDay(end, daysToRetreat, holidays) {
  let { date, used } = end;
  let remaining = daysToRetreat;
  while (remaining > DAY_EPSILON) {
    if (used <= DAY_EPSILON) {
      date = addDays(date, -1);
      while (isWeekend(date) || holidays.has(dayKey(date))) date = addDays(date, -1);
      used = dayCapacity(date);
      continue;
    }
    if (remaining <= used + DAY_EPSILON) {
      used = roundDay(used - remaining);
      remaining = 0;
    } else {
      remaining = roundDay(remaining - used);
      used = 0;
    }
  }
  // Canonicalize: landing exactly at this day's full capacity is the same
  // instant as the start of the next working day at used=0 — advance never
  // returns the "full capacity" form, so retreat can't either, or the two
  // would compare as different positions for what is really the same instant.
  if (used >= dayCapacity(date) - DAY_EPSILON) {
    date = nextWorkingDay(addDays(date, 1), holidays);
    used = 0;
  }
  return { date, used: roundDay(used) };
}

// Compare two fractional positions: negative if a < b, positive if a > b, 0 if equal.
function compareFractionalSlot(a, b) {
  const dk = a.date.getTime() - b.date.getTime();
  if (dk !== 0) return dk;
  return a.used - b.used;
}

// Get the Monday of the week containing date d, formatted as ISO date string
function getWeekKey(d) {
  const dow = d.getDay();
  const offset = dow === 0 ? -6 : 1 - dow;
  const monday = addDays(d, offset);
  return dayKey(monday);
}

// Format a date as "w/c Mon 4 May" (week-commencing label)
function fmtWeekCommencing(d) {
  const dow = d.getDay();
  const offset = dow === 0 ? -6 : 1 - dow;
  const monday = addDays(d, offset);
  return "w/c " + monday.toLocaleDateString("en-GB", {
    weekday: "short", day: "numeric", month: "short"
  });
}

// --- Complexity features (preset menu of common extras) ---
// Each feature adds time. 'perCab' adds days × the count entered.
// 'flat' adds a fixed number of days regardless of count.
// You can add as many features to a job as you like.
const COMPLEXITY_FEATURES = {
  stained_internals:  { label: "Stained internals",        type: "perCab", days: 0.5 },
  stained_externals:  { label: "Stained externals",        type: "perCab", days: 0.75 },
  curved_doors:       { label: "Curved doors",             type: "perCab", days: 1.0 },
  glazed_doors:       { label: "Glazed doors",             type: "perCab", days: 0.5 },
  integrated_appl:    { label: "Integrated appliance housing", type: "perCab", days: 0.5 },
  custom_inlay:       { label: "Custom inlay / detailing", type: "perCab", days: 0.75 },
  oversize_island:    { label: "Oversize island",          type: "flat",   days: 2 },
  bespoke_dresser:    { label: "Bespoke dresser",          type: "flat",   days: 2 },
  client_choices_pending: { label: "Awaiting client choices", type: "hold", days: 5 },
  worktop_long_lead:  { label: "Long-lead worktop (stone/special)", type: "templateExtra", days: 7 },
  custom:             { label: "Custom (set days manually)", type: "custom", days: 1 },
};

// --- Job model ---
function newJob() {
  return {
    id: "job_" + Math.random().toString(36).slice(2, 9),
    name: "",
    cabinets: { painted_shaker: 0, beaded_shaker: 0, oak_shaker: 0, fluted_reeded: 0, bandsawn_oak: 0, fenix: 0 },
    features: [],            // array of { id, key, count, customDays, customLabel }
    targetInstallWeek: "",   // ISO date for target install start
    installOverride: "",     // ISO date for manual drag-and-drop override (takes priority over target)
    installDaysOverride: 0,  // manual override of install duration (0 = use formula)
    teamInstall: false,      // if true, all 3 fitters on site for this install (rare, e.g. distant jobs needing a hotel)
    secondaryInstaller: "",  // optional second fitter on the same install (empty = solo)
    deliveryDate: "",        // ISO date of when the van delivers (empty = day 1 of install)
    machiningOverride: "",   // ISO date — manual machining start, overrides auto-calc
    machiningDaysOverride: 0,// manual machining duration in days (0 = use auto-calc)
    benchOverride: "",          // ISO date, empty = auto (flows from bench cursor)
    benchDaysOverride: 0,       // days, 0 = auto (from cabinet counts and rates)
    benchOverrideUsed: 0,       // 0 = start of day, 0.5 = half a day in (from dragging to a half-day position)
    finishingOverride: "",
    finishingDaysOverride: 0,
    finishingOverrideUsed: 0,
    reassemblyOverride: "",
    reassemblyDaysOverride: 0,
    reassemblyOverrideUsed: 0,
    installer: "auto",       // "auto" | "Steve" | "Thompson" | "Chris"
    machiningDays: 3,        // default machining duration
    notes: "",
    locked: false,           // if true, scheduler won't move it
    manualStart: "",         // optional manual start date (ISO)
    colour: { name: "", hex: "" }, // paint/finish colour — floor board groups booth runs by this
    boothRunId: "",          // jobs sprayed together to save a colour changeover (see booth-run warnings)
    priorityRank: null,      // manual production-priority order, set by dragging the job's name in the Gantt. null = not yet manually ordered, falls back to deadline-driven order.
    addedAt: dayKey(new Date()), // ISO day the job was created — its production is never auto-placed before this (see scheduleSingleJob). Jobs created before this field existed have none and are unaffected.
  };
}

// Compute total time impact of features, broken down by where it lands
function featureImpact(features) {
  let perCabExtra = 0;   // adds to bench/finishing (per-cabinet work)
  let flatExtra = 0;     // adds to bench/finishing as a flat amount
  let holdExtra = 0;     // adds hold/wait time at the start
  let templateExtra = 0; // adds to gap between delivery and template
  for (const f of (features || [])) {
    const def = COMPLEXITY_FEATURES[f.key];
    if (!def) continue;
    const days = f.key === "custom" ? (f.customDays || 0) : def.days;
    if (def.type === "perCab") perCabExtra += days * (f.count || 0);
    else if (def.type === "flat") flatExtra += days;
    else if (def.type === "hold") holdExtra += days;
    else if (def.type === "templateExtra") templateExtra += days;
    else if (def.type === "custom") flatExtra += days;
  }
  return { perCabExtra, flatExtra, holdExtra, templateExtra };
}

// Convert cabinet mix into bench-days using each type's own rate.
// Each cabinet type takes (count / rate) days. Mixed jobs add up. Returns the
// true fractional day count — no rounding to a half-day minimum, so a small
// job doesn't force capacity to be wasted rounding it up.
// Core scheduling rounds each job's total bench/finishing/reassembly time up
// to the nearest half day (with a 0.5-day floor), same as before the
// fractional rewrite. The floor board's own day-by-day cabinet breakdown
// (cncQueueDayLayout/stageQueueDayLayout/cabinetEntriesFor) still works
// from each style's EXACT count and rate, independent of this rounding —
// so partial-day sharing between jobs still displays precisely. Rounding
// here is about
// keeping the overall schedule's month-spanning positions stable: an exact,
// unrounded total compounds small savings across months of backlog into
// large, disruptive drift versus what the workshop is used to seeing.
function roundToHalf(days) {
  return Math.max(0.5, Math.round(days * 2) / 2);
}
function benchDaysForJob(job) {
  let days = 0;
  for (const [type, count] of Object.entries(job.cabinets)) {
    if (count > 0) days += count / CABINET_TYPES[type].rate;
  }
  const impact = featureImpact(job.features);
  days += impact.perCabExtra;
  return roundToHalf(days);
}

function totalCabinets(job) {
  return Object.values(job.cabinets).reduce((a, b) => a + b, 0);
}

// ============================================================
// DAY LAYOUT
// ============================================================
// The scheduler positions each stage as one interval per job — a start, an
// end, a duration. That can't answer "what's on the bench Tuesday", which is
// the question the floor board asks. The day layout is a by-product of the
// same fractional-day fill used to position bench/finishing: walking each
// job's cabinet mix, style by style, across the calendar produces exactly
// the day-by-day breakdown the board needs, batches included for free (a
// batch is simply whatever landed on one day).
//
// Padding only touches painted finishes — painted shaker and beaded shaker.
// Oak and fluted/reeded pass straight through with no padding days at all.
const PADDED_STYLES = ["painted_shaker", "beaded_shaker"];

// rateScale lets the day layout reflect a job that's been overbooked — extra
// hours/hands thrown at it so it clears faster than the standard rate. 1
// (the default) means the standard rate; computeDayLayout passes a scaled
// value derived from how much smaller a stage's actual (possibly
// benchDaysOverride'd) duration is than its nominal cabinet-math duration.
function cabinetEntriesFor(job, rateScale = 1) {
  return Object.keys(CABINET_TYPES)
    .map(style => ({ style, count: job.cabinets[style] || 0, rate: CABINET_TYPES[style].rate * rateScale }))
    .filter(e => e.count > 0);
}

// Compares each style's assumed rate (CABINET_TYPES) against what the floor
// board's own bench taps show it actually running at, once there's enough
// real data to say. Read-only reporting — nothing here changes the
// schedule. If a style's actual pace looks meaningfully different, updating
// the rate constant is a deliberate, tested code change, the same as every
// other capacity assumption in this app — not something applied
// automatically off a handful of days that might just be a bad week.
//
// Only single-style jobs count towards a style's sample: a mixed-style
// job's daily tap count can't be split back out into "how many were
// painted vs oak" after the fact, so including it would just be a guess.
function computeRateReview(floorActuals, jobs) {
  const jobById = new Map(jobs.map(j => [j.id, j]));
  const byStyle = {};
  Object.keys(CABINET_TYPES).forEach(s => { byStyle[s] = new Map(); }); // jobId -> {total, days:Set}

  Object.entries(floorActuals || {}).forEach(([dateKey, record]) => {
    const bench = record?.bench || {};
    Object.entries(bench).forEach(([jobId, count]) => {
      if (!count || count <= 0) return;
      const job = jobById.get(jobId);
      if (!job) return;
      const styles = Object.entries(job.cabinets || {}).filter(([, c]) => c > 0);
      if (styles.length !== 1) return; // mixed-style job — can't attribute, skip
      const [style] = styles[0];
      if (!byStyle[style]) return;
      const entry = byStyle[style].get(jobId) || { total: 0, days: new Set() };
      entry.total += count;
      entry.days.add(dateKey);
      byStyle[style].set(jobId, entry);
    });
  });

  return Object.keys(CABINET_TYPES).map(style => {
    const jobSamples = [...byStyle[style].values()];
    const assumedRate = CABINET_TYPES[style].rate;
    if (jobSamples.length === 0) {
      return { style, label: CABINET_TYPES[style].label, assumedRate, actualRate: null, sampleJobs: 0, sampleDays: 0 };
    }
    // Weight each job's own rate (its total ÷ its own active days) by how
    // many cabinets it contributed, so a big job's real pace counts for
    // more than a small job that happened to land on an odd day.
    let weightedSum = 0, totalCabinets = 0, totalDays = 0;
    jobSamples.forEach(({ total, days }) => {
      weightedSum += (total / days.size) * total;
      totalCabinets += total;
      totalDays += days.size;
    });
    const actualRate = totalCabinets > 0 ? Math.round((weightedSum / totalCabinets) * 10) / 10 : null;
    return { style, label: CABINET_TYPES[style].label, assumedRate, actualRate, sampleJobs: jobSamples.length, sampleDays: totalDays };
  });
}

// Rounds a day's raw cabinet total for display, but never rounds a genuinely
// nonzero remainder down to 0 — the tail end of a job's stage (e.g. its last
// working day, where a fraction of a cabinet's worth of rated time is left)
// would otherwise vanish from the floor board entirely, even though the
// main Gantt still shows the job occupying that stage that day. See
// project_floor_board_reasm_rounding.
function roundedCabinetsForDisplay(raw) {
  if (raw <= DAY_EPSILON) return 0;
  return Math.max(1, Math.round(raw));
}

// CNC cutting is the one truly continuous resource in the workshop — raw
// cutting flows seamlessly from one job's panels straight into the next's.
// So the floor board's CNC target isn't positioned as a per-job block at
// all: this walks EVERY job's cabinets, in the same queue order used
// everywhere else, through the CNC line at each style's standard rate,
// spanning the whole backlog in one continuous pass from settings.startDate
// instead of restarting at each job's own start date. That's what keeps a
// target on the CNC card every working day there's still backlog to cut,
// instead of it going idle between one job's own machining block and the
// next's. Bench/finishing/reassembly use the same continuous-queue model —
// see stageQueueDayLayout below — for the same reason.
function cncQueueDayLayout(scheduledJobs, holidays, startDate) {
  const byDate = new Map();
  let cursor = normalizeToWorkingDay({ date: startDate, used: 0 }, holidays);
  scheduledJobs.forEach(job => {
    if (totalCabinets(job) === 0) return;
    const colour = job.colour || { name: "", hex: "" };
    const entries = cabinetEntriesFor(job);
    entries.forEach(({ style, count, rate }) => {
      let remaining = count;
      while (remaining > DAY_EPSILON) {
        const availableToday = fridayAwareCapacity(cursor.date) - cursor.used;
        if (availableToday <= DAY_EPSILON) {
          cursor = normalizeToWorkingDay({ date: nextWorkingDay(addDays(cursor.date, 1), holidays), used: 0 }, holidays);
          continue;
        }
        const daysForRemaining = remaining / rate;
        const daysConsumedToday = Math.min(daysForRemaining, availableToday);
        const cabinetsToday = roundDay(daysConsumedToday * rate);
        const k = dayKey(cursor.date);
        if (!byDate.has(k)) byDate.set(k, []);
        byDate.get(k).push({ jobId: job.id, jobName: job.name, colour, style, cabinets: cabinetsToday });
        remaining = roundDay(remaining - cabinetsToday);
        cursor = advanceFractionalDay(cursor, daysConsumedToday, holidays);
      }
    });
  });
  return byDate;
}

// Same continuous-queue model as CNC (above), for bench, finishing, and
// reassembly — display-only, never touches the real scheduled task dates
// (the Gantt bars, which stay exactly as computed: each job's own
// dedicated block, unchanged). Without this, a job whose real cabinet
// work finishes early within its own block (e.g. most of its cabinets
// went through on the first few days, leaving only a sliver on the last)
// makes the floor board's target for that day crater to near-zero, even
// though there's a next job in the queue that's genuinely ready to fill
// the rest of the day — see project_floor_board_queue_fill.
//
// Each job's own task.startSlot for the stage is still respected as a
// floor — this never pulls a job's cabinets in before that job's own
// prerequisites (previous stage, pins, capacity conflicts — all already
// resolved by scheduleJobs) say it can genuinely begin. But if the queue
// still has capacity left on a day after an earlier job's cabinets run
// out, the next job whose own start has already arrived slots straight
// into that gap instead of waiting for its own block to start.
//
// Jobs are walked in order of their own startSlot for THIS stage, not
// scheduledJobs' install-priority order — a job with a later install date
// can easily have an earlier bench/finishing/reassembly slot (slack,
// pinned dates, etc.), and the shared cursor only ever moves forward, so
// processing in priority order could skip a job's real start entirely and
// misattribute its cabinets to whatever later day the cursor had already
// reached.
function stageQueueDayLayout(scheduledJobs, stageKey, rateScaleFor, holidays) {
  const byDate = new Map();
  const withTask = scheduledJobs
    .map(job => ({ job, task: (job.tasks || []).find(t => t.stage === stageKey) }))
    .filter(({ job, task }) => task?.startSlot && totalCabinets(job) > 0)
    .sort((a, b) => compareFractionalSlot(a.task.startSlot, b.task.startSlot));
  let cursor = null;
  withTask.forEach(({ job, task }) => {
    const jobStart = normalizeToWorkingDay(task.startSlot, holidays);
    if (!cursor || compareFractionalSlot(jobStart, cursor) > 0) cursor = jobStart;
    const colour = job.colour || { name: "", hex: "" };
    const entries = cabinetEntriesFor(job, rateScaleFor(job, task));
    entries.forEach(({ style, count, rate }) => {
      let remaining = count;
      while (remaining > DAY_EPSILON) {
        const availableToday = fridayAwareCapacity(cursor.date) - cursor.used;
        if (availableToday <= DAY_EPSILON) {
          cursor = normalizeToWorkingDay({ date: nextWorkingDay(addDays(cursor.date, 1), holidays), used: 0 }, holidays);
          continue;
        }
        const daysForRemaining = remaining / rate;
        const daysConsumedToday = Math.min(daysForRemaining, availableToday);
        const cabinetsToday = roundDay(daysConsumedToday * rate);
        const k = dayKey(cursor.date);
        if (!byDate.has(k)) byDate.set(k, []);
        byDate.get(k).push({ jobId: job.id, jobName: job.name, colour, style, cabinets: cabinetsToday });
        remaining = roundDay(remaining - cabinetsToday);
        cursor = advanceFractionalDay(cursor, daysConsumedToday, holidays);
      }
    });
  });
  return byDate;
}


function mixFromEntries(entries) {
  const mix = {};
  (entries || []).forEach(e => { mix[e.style] = roundDay((mix[e.style] || 0) + e.cabinets); });
  return mix;
}

// Groups a stage's queue-day-layout entries by job for one day and emits
// one rounded entry per job via addEntry — shared by cnc/bench/finishing/
// reassembly below so they batch and round identically.
function emitQueueDay(addEntry, stage, dateKey, dayEntries, extra) {
  const byJob = new Map();
  dayEntries.forEach(e => {
    if (!byJob.has(e.jobId)) byJob.set(e.jobId, { jobName: e.jobName, colour: e.colour, entries: [] });
    byJob.get(e.jobId).entries.push(e);
  });
  let batch = 0;
  byJob.forEach(({ jobName, colour, entries }, jobId) => {
    batch++;
    const cabinets = roundedCabinetsForDisplay(entries.reduce((a, e) => a + e.cabinets, 0));
    if (cabinets > 0) addEntry(dateKey, stage, { jobId, jobName, batch, cabinets, colour, mix: mixFromEntries(entries), ...(extra ? extra(entries) : {}) });
  });
}

// Build the full day layout: { dateKey: { stage: [{jobId,jobName,batch,cabinets,colour,mix}] } }.
// CNC, bench, finishing and reassembly are each computed once up front as
// one continuous queue across the whole backlog (see cncQueueDayLayout /
// stageQueueDayLayout) rather than per job, so a target never craters to
// near-zero just because one job's own cabinets happen to run out partway
// through a day — the next job in the queue fills the rest, same as a real
// bench/spray booth/reassembly area would in practice. This is entirely
// display-only: the Gantt's own per-job blocks (job.tasks) are untouched.
// "Bench prep" — frame, door and drawer making — is the cabinets going to
// bench the next working day, so it's derived straight from bench's own
// day-by-day numbers, shifted back one working day, rather than paced
// separately. Finishing splits into "spray" and "pad" (pad is whichever
// painted-family cabinets land on a given finishing day) — display-only,
// the scheduler itself still has one finishing stage.
function computeDayLayout(scheduled, holidays, settings) {
  const layout = {};
  const addEntry = (dateKey, stage, entry) => {
    if (!layout[dateKey]) layout[dateKey] = {};
    if (!layout[dateKey][stage]) layout[dateKey][stage] = [];
    layout[dateKey][stage].push(entry);
  };

  const cncByDate = cncQueueDayLayout(scheduled, holidays, nextWorkingDay(parseISO(settings.startDate), holidays));
  [...cncByDate.keys()].sort().forEach(k => emitQueueDay(addEntry, "cnc", k, cncByDate.get(k)));

  // A stage whose actual days (task.days, which reflects any
  // benchDaysOverride/finishingDaysOverride/reassemblyDaysOverride) is
  // smaller than its nominal cabinet-math days has been overbooked — extra
  // hours/hands thrown at it to clear faster than the standard rate. Scale
  // that stage's own day-layout rate up to match, so the floor board's
  // cabinets/day reflects the actual pace rather than the standard one.
  // Unoverridden stages have task.days === nominal, so scale is exactly 1.
  const benchByDate = stageQueueDayLayout(scheduled, "bench", (job, task) => {
    const nominalBenchDays = benchDaysForJob(job);
    return task.days > 0 ? nominalBenchDays / task.days : 1;
  }, holidays);
  [...benchByDate.keys()].sort().forEach(k => {
    emitQueueDay(addEntry, "bench", k, benchByDate.get(k));
    (layout[k]?.bench || []).forEach(({ jobId, jobName, batch, cabinets, colour, mix }) => {
      let prepDate = addDays(parseISO(k), -1);
      while (isWeekend(prepDate) || holidays.has(dayKey(prepDate))) prepDate = addDays(prepDate, -1);
      addEntry(dayKey(prepDate), "prep", { jobId, jobName, batch, cabinets, colour, mix });
    });
  });

  const finishByDate = stageQueueDayLayout(scheduled, "finishing", (job, task) => {
    const nominalFinishDays = benchDaysForJob(job) + featureImpact(job.features).flatExtra;
    return task.days > 0 ? nominalFinishDays / task.days : 1;
  }, holidays);
  [...finishByDate.keys()].sort().forEach(k => {
    const dayEntries = finishByDate.get(k);
    emitQueueDay(addEntry, "spray", k, dayEntries);
    emitQueueDay(addEntry, "pad", k, dayEntries.filter(e => PADDED_STYLES.includes(e.style)));
  });

  const reasmByDate = stageQueueDayLayout(scheduled, "reassembly", (job, task) => {
    const nominalBenchDays = benchDaysForJob(job);
    return task.days > 0 ? nominalBenchDays / task.days : 1;
  }, holidays);
  [...reasmByDate.keys()].sort().forEach(k => emitQueueDay(addEntry, "reasm", k, reasmByDate.get(k)));

  return layout;
}

// Extract customer name from a job name by stripping common trailing room-name suffixes.
// "Smith Kitchen" → "Smith", "Cromwell House Living Room" → "Cromwell House", "Belchamber" → "Belchamber"
const ROOM_SUFFIXES = [
  "kitchen", "utility", "living room", "laundry", "bathroom", "bathrooms",
  "dressing room", "pantry", "boot room", "boot-room", "wet room",
];
function customerFromJobName(name) {
  if (!name) return "";
  let n = name.trim();
  const lower = n.toLowerCase();
  for (const suffix of ROOM_SUFFIXES) {
    if (lower.endsWith(" " + suffix)) {
      return n.slice(0, n.length - suffix.length - 1).trim();
    }
  }
  return n;
}

// Compute install days from total cabinet count using a tiered rule.
// ≤20 cabs = 4 days, 21-27 = 5 days, 28-33 = 6 days, 34+ = 7 days.
// Matches real-world fit timings better than a linear formula.
function installDaysForCabinets(totalCabs) {
  if (totalCabs <= 0) return 0.5;
  if (totalCabs <= 20) return 4;
  if (totalCabs <= 27) return 5;
  if (totalCabs <= 33) return 6;
  return 7;
}

// Determine the dominant type for a job (for finishing rate)
function dominantType(job) {
  let best = "painted_shaker", bestCount = -1;
  for (const [t, c] of Object.entries(job.cabinets)) {
    if (c > bestCount) { bestCount = c; best = t; }
  }
  return best;
}

// Find the earliest date from 'earliest' onwards where 'fitter' has a continuous
// block of 'days' working days with no existing install booking.
// Check if a fitter has any holiday that overlaps the given date range [start, end).
// fitterHolidays is an array of { fitter, start, end } where dates are ISO strings.
function fitterOnHolidayDuring(fitter, start, end, fitterHolidays) {
  if (!fitterHolidays || fitterHolidays.length === 0) return null;
  for (const h of fitterHolidays) {
    if (h.fitter !== fitter) continue;
    const hStart = parseISO(h.start);
    const hEnd = addDays(parseISO(h.end), 1); // h.end is inclusive
    if (start < hEnd && end > hStart) return h;
  }
  return null;
}

// Earliest date a fitter is actually free to take this on — used to pick the
// best available fitter when auto-assigning, and to find an alternative when
// the chosen one is on holiday. Still avoids existing bookings here: that's
// load-balancing between fitters (a good thing, never part of the "rigid"
// complaint), not the collision-blocking that got removed elsewhere. Once a
// fitter+date is actually decided, a clash with it is allowed and just
// produces a warning — see the collision check below where installer is set.
function findEarliestInstallSlot(fitter, earliest, days, state, holidays, fitterHolidays) {
  const sched = state.installerSchedules[fitter] || [];
  let proposedStart = earliest;
  let collision = true;
  let safety = 0;
  while (collision && safety < 100) {
    collision = false;
    const proposedSeq = workingDaysSeq(proposedStart, days, holidays);
    const propEnd = addDays(proposedSeq[proposedSeq.length - 1], 1);
    // Check existing fitter bookings
    for (const booked of sched) {
      if (proposedSeq[0] < booked.end && propEnd > booked.start) {
        collision = true;
        proposedStart = nextWorkingDay(booked.end, holidays);
        break;
      }
    }
    if (collision) { safety++; continue; }
    // Check fitter holidays
    const onHol = fitterOnHolidayDuring(fitter, proposedSeq[0], propEnd, fitterHolidays);
    if (onHol) {
      collision = true;
      proposedStart = nextWorkingDay(addDays(parseISO(onHol.end), 1), holidays);
    }
    safety++;
  }
  return proposedStart;
}

// ============================================================
// OCCUPIED-INTERVAL HELPERS (bench / finishing capacity)
// ============================================================
// Bench and finishing are shared linear resources — only one job can occupy
// a given half-slot. Pinned jobs (benchOverride / finishingOverride) reserve
// a fixed interval; unpinned jobs flow around whatever's already reserved,
// filling gaps rather than just queuing after the last thing scheduled.
// ============================================================

// Do two fractional intervals [aStart,aEnd) and [bStart,bEnd) overlap?
function slotsOverlap(aStart, aEnd, bStart, bEnd) {
  return compareFractionalSlot(aStart, bEnd) < 0 && compareFractionalSlot(bStart, aEnd) < 0;
}

// Compute the fixed {startSlot, endSlot} for a pinned (overridden) interval.
// Pure — depends only on the job's own override fields, never on other jobs'
// state — so pass 1 (pinning) and pass 2 (scheduling) always agree. An
// override date always pins the START of a working day (used: 0) — you can
// pin which day a stage starts, not which fraction of it it starts at.
// usedOverride lets a dragged/pinned override start partway through its day
// (e.g. after lunch) instead of only ever at the start of it — capped to
// that day's own capacity (relevant for Friday, whose capacity is already
// less than a full day) and otherwise passed straight to normalizeToWorkingDay,
// which already knows how to roll over if `used` reaches or exceeds capacity.
function computeOverrideInterval(overrideISO, daysOverride, autoDays, holidays, usedOverride = 0) {
  const parsed = parseISO(overrideISO);
  const normDate = (isWeekend(parsed) || holidays.has(dayKey(parsed)))
    ? nextWorkingDay(parsed, holidays)
    : parsed;
  const cappedUsed = Math.max(0, Math.min(usedOverride || 0, dayCapacity(normDate)));
  const startSlot = normalizeToWorkingDay({ date: normDate, used: cappedUsed }, holidays);
  const days = (daysOverride && daysOverride > 0) ? daysOverride : autoDays;
  const endSlot = advanceFractionalDay(startSlot, days, holidays);
  return { startSlot, endSlot };
}

// Walk forward from afterSlot and return the first position where `daysNeeded`
// days of work fit without overlapping anything in `occupied`
// ([{startSlot, endSlot}, ...]). Generic — reused for both bench and finishing
// capacity, since both are single shared resources with the same "no overlap,
// fill gaps" rule.
function findFreeBenchSlot(afterSlot, daysNeeded, occupied, holidays) {
  let candidate = normalizeToWorkingDay(afterSlot, holidays);
  const sorted = [...occupied].sort((a, b) => compareFractionalSlot(a.startSlot, b.startSlot));
  for (const block of sorted) {
    if (compareFractionalSlot(block.endSlot, candidate) <= 0) continue; // already behind us
    const candidateEnd = advanceFractionalDay(candidate, daysNeeded, holidays);
    if (compareFractionalSlot(candidateEnd, block.startSlot) <= 0) {
      return candidate; // fits entirely before this block
    }
    candidate = normalizeToWorkingDay(block.endSlot, holidays); // jump past it
  }
  return candidate;
}

// Whole-day analog of findFreeBenchSlot, for the machining/CNC line — it has
// no fractional-day model, just plain start/end dates. Walk forward from
// afterDate and return the first date where `daysNeeded` working days fit
// without overlapping anything in `occupied` ([{start, end}, ...], end
// exclusive) — same "no overlap, fill any gap" rule as bench, so the CNC
// line never sits idle between two unpinned jobs when there's backlog ready
// to pull forward into it.
function findFreeMachiningSlot(afterDate, daysNeeded, occupied, holidays) {
  let candidate = nextWorkingDay(afterDate, holidays);
  const sorted = [...occupied].sort((a, b) => a.start - b.start);
  for (const block of sorted) {
    if (block.end <= candidate) continue; // already behind us
    const candidateSeq = workingDaysSeq(candidate, daysNeeded, holidays);
    const candidateEnd = addDays(candidateSeq[candidateSeq.length - 1], 1);
    if (candidateEnd <= block.start) {
      return candidate; // fits entirely before this block
    }
    candidate = nextWorkingDay(block.end, holidays); // jump past it
  }
  return candidate;
}

// Backward mirror of findFreeBenchSlot: walk backward from beforeSlot and
// return the LATEST position at or before it where `daysNeeded` days of work
// fit without overlapping anything in `occupied`. Used to schedule jobs with
// slack "as late as safely possible" instead of "as early as possible", so
// jobs with a distant deadline don't needlessly claim near-term capacity that
// more urgent work could use.
function findLatestFreeBenchSlot(beforeSlot, daysNeeded, occupied, holidays) {
  let candidateStart = normalizeToWorkingDayBackward(beforeSlot, holidays);
  // Descending by end: the block reaching latest into the future is checked
  // first — clearing it also clears any block nested inside its range, and
  // any block starting after it must have an even later end (so it would
  // already have been sorted, and checked, before it).
  const sorted = [...occupied].sort((a, b) => compareFractionalSlot(b.endSlot, a.endSlot));
  for (const block of sorted) {
    const candidateEnd = advanceFractionalDay(candidateStart, daysNeeded, holidays);
    if (compareFractionalSlot(block.startSlot, candidateEnd) >= 0) continue; // entirely ahead of us
    if (compareFractionalSlot(candidateStart, block.endSlot) >= 0) {
      return candidateStart; // fits entirely after this block ends
    }
    // Overlaps — retreat so our window ends exactly when this block starts.
    candidateStart = normalizeToWorkingDayBackward(
      retreatFractionalDay(block.startSlot, daysNeeded, holidays), holidays
    );
  }
  return candidateStart;
}

// ============================================================
// SCHEDULER
// ============================================================
// Forward-schedules all jobs in order, respecting:
//  - bench capacity (1 job at a time on bench, occupies benchDays)
//  - finishing starts day after bench starts, runs same length + flatBuffer
//  - finishing capacity treated as same-rate parallel to bench but offset
//  - hold/buffer days before machining
//  - machining days before bench
//  - delivery 1 day after finishing ends
//  - worktop template 7 working days after delivery
//  - install 1 working day after template (configurable)
//  - installer availability (no double-booking fitters)
//  - bank holidays and weekends
// ============================================================

// A job with no manual priorityRank falls back to its deadline — pinned
// install/target week first, then manual-start, then whatever's left, the
// exact same commitment-driven order as always (unchanged from before
// priorityRank existed — verified as a no-op against real data). Expressed
// as a millisecond timestamp so a manually-set priorityRank, which is
// computed on this same deadline-ish scale (see GanttView's drag handler,
// which interpolates using this same function, not bench timing), is
// genuinely comparable to it — an ISO date string sorts identically either
// way, so this is a no-op for the deadline-vs-deadline case.
function deadlineSortKey(job) {
  const pin = job.installOverride || job.targetInstallWeek;
  const dateStr = pin || job.manualStart || "9999-12-31";
  return new Date(dateStr).getTime();
}

// Decides which job claims shared bench/machining/finishing capacity first.
// A manually-set priorityRank (dragged in the Gantt) sits on the exact same
// number line as everyone else's deadline-driven fallback, rather than
// unconditionally beating every unranked job — that's what lets dragging a
// job DOWN actually push it behind unranked jobs too (a delayed job letting
// others fall forward into the gap), not just move ranked jobs around each
// other. When no job has ever been ranked, every comparison falls through
// to the original pinned install / manualStart logic — a deliberate no-op
// for that case.
function compareJobPriority(a, b) {
  const aKey = a.priorityRank != null ? a.priorityRank : deadlineSortKey(a);
  const bKey = b.priorityRank != null ? b.priorityRank : deadlineSortKey(b);
  return aKey - bKey;
}

// Finished work must not move. The whole schedule hangs off one global
// settings.startDate, and sliding it (the weekly check-in / variance review,
// or editing it by hand) used to re-flow every auto-placed job from the very
// first one — including jobs installed months ago. Measured on the live data:
// a 3-5 day slide moved nothing among the 24 current/upcoming jobs (they're
// pinned) and rewrote dates on 31 finished ones.
//
// So once the start date has been moved, settings.historyStartDate remembers
// the one history was laid out with. Pass A schedules with THAT date to find
// where finished jobs (install already past) really sit; pass B then pins
// those jobs to exactly those positions and schedules everything with the
// real start date. Until a slide happens there is no historyStartDate and
// this is a straight call to the engine, so nothing changes.
function scheduleJobs(jobs, holidays, settings) {
  const hist = settings.historyStartDate;
  if (!hist || hist === settings.startDate) return scheduleJobsCore(jobs, holidays, settings);

  const passA = scheduleJobsCore(jobs, holidays, { ...settings, startDate: hist });
  const today = dayKey(new Date());
  const finishedA = new Map();
  passA.scheduled.forEach(j => {
    const inst = j.tasks?.find(t => t.stage === "install");
    if (inst && dayKey(inst.start) < today) finishedA.set(j.id, j);
  });
  if (!finishedA.size) return scheduleJobsCore(jobs, holidays, settings);

  const pinsFrom = (a, job) => {
    const t = (stage) => a.tasks?.find(x => x.stage === stage);
    const pins = {};
    const mach = t("machining"), bench = t("bench"), fin = t("finishing"), reas = t("reassembly"), inst = t("install");
    if (mach) { pins.machiningOverride = dayKey(mach.start); pins.machiningDaysOverride = mach.days; }
    if (bench) { pins.benchOverride = dayKey(bench.start); pins.benchDaysOverride = bench.days; pins.benchOverrideUsed = bench.startSlot?.used || 0; }
    if (fin) { pins.finishingOverride = dayKey(fin.start); pins.finishingDaysOverride = fin.days; pins.finishingOverrideUsed = fin.startSlot?.used || 0; }
    if (reas) { pins.reassemblyOverride = dayKey(reas.start); pins.reassemblyDaysOverride = reas.days; pins.reassemblyOverrideUsed = reas.startSlot?.used || 0; }
    if (inst) {
      pins.installOverride = dayKey(inst.start);
      pins.installDaysOverride = Math.ceil(inst.days);
      if (inst.installer && inst.installer !== "Team" && !job.teamInstall) pins.installer = inst.installer;
    }
    return pins;
  };
  const OVERRIDE_FIELDS = ["machiningOverride", "machiningDaysOverride", "benchOverride", "benchDaysOverride", "benchOverrideUsed",
    "finishingOverride", "finishingDaysOverride", "finishingOverrideUsed", "reassemblyOverride", "reassemblyDaysOverride",
    "reassemblyOverrideUsed", "installOverride", "installDaysOverride", "installer"];
  const jobsB = jobs.map(job => finishedA.has(job.id) ? { ...job, ...pinsFrom(finishedA.get(job.id), job) } : job);
  const passB = scheduleJobsCore(jobsB, holidays, settings);

  // The pins above are scaffolding, not user edits: put the job's real
  // override fields back on the returned object and keep pass A's "is this
  // bar overridden" flags, so finished jobs don't suddenly look hand-pinned.
  const origById = new Map(jobs.map(j => [j.id, j]));
  passB.scheduled = passB.scheduled.map(j => {
    if (!finishedA.has(j.id)) return j;
    const orig = origById.get(j.id);
    const restored = { ...j };
    OVERRIDE_FIELDS.forEach(f => { restored[f] = orig[f]; });
    const a = finishedA.get(j.id);
    restored.tasks = (j.tasks || []).map(t => {
      const at = a.tasks?.find(x => x.stage === t.stage);
      return at ? { ...t, isOverridden: at.isOverridden } : t;
    });
    return restored;
  });
  return passB;
}

function scheduleJobsCore(jobs, holidays, settings) {
  settings = { ...settings, fitterHolidays: withFitterStarts(settings.fitterHolidays) };
  const sorted = [...jobs].sort(compareJobPriority);

  const state = {
    machiningOccupied: [], // [{start, end, jobName, jobId}] — pinned + placed CNC blocks (end exclusive)
    benchOccupied: [],      // [{startSlot, endSlot, jobName, jobId}] — pinned + placed bench blocks
    finishingOccupied: [],  // same shape, for finishing capacity
    installerSchedules: {},
    installBookings: [],   // [{customer, jobName, start, end, installer, cabCount, weekKey}]
    vanBookings: [],       // [{date, jobName, isSibling}] — 1 van can do 1 delivery per day
    // Where the manually-ranked queue currently ends, updated as each
    // ranked job's bench gets placed. A ranked job's ASAP search starts
    // here instead of at settings.startDate, so it chains onto the back
    // of the priority queue specifically — not onto the first gap
    // anywhere in the whole year, which could easily be an early slot
    // that has nothing to do with its actual rank.
    rankedBenchFrontier: null,
  };
  FITTERS.forEach(f => state.installerSchedules[f] = []);

  const scheduled = [];
  const warnings = [];

  // PASS 1: pin every job with a machining/bench/finishing override into the
  // occupied arrays before anything else is scheduled. Pinned jobs are fixed
  // points — unpinned jobs (pass 2) flow tight around them, filling gaps.
  for (const job of sorted) {
    const impact = featureImpact(job.features);
    if (totalCabinets(job) === 0 && impact.holdExtra === 0) continue;
    const nominalBenchDays = benchDaysForJob(job);

    if (job.machiningOverride) {
      // Only the CNC-cutting portion (everything but the last day) shares
      // the machining line — the last day is bench prep (frame/door/drawer
      // making), a different job entirely, done by different hands, so it
      // doesn't block the CNC line for anyone else.
      const cabCountForMach = totalCabinets(job);
      const autoMachDays = (cabCountForMach < 9)
        ? Math.max(1, Math.ceil(nominalBenchDays))
        : Math.max(Math.ceil(nominalBenchDays), job.machiningDays || 0);
      const machDays = (job.machiningDaysOverride && job.machiningDaysOverride > 0)
        ? job.machiningDaysOverride
        : autoMachDays;
      const cncDaysPin = Math.max(0, machDays - 1);
      if (cncDaysPin > 0) {
        const parsed = parseISO(job.machiningOverride);
        const mStart = (isWeekend(parsed) || holidays.has(dayKey(parsed))) ? nextWorkingDay(parsed, holidays) : parsed;
        const mSeq = workingDaysSeq(mStart, cncDaysPin, holidays);
        const mEnd = addDays(mSeq[mSeq.length - 1], 1);
        for (const existing of state.machiningOccupied) {
          if (mStart < existing.end && existing.start < mEnd) {
            warnings.push({
              jobId: job.id,
              jobName: job.name,
              type: "buffer_too_tight",
              message: `Machining pinned to ${fmtUK(mStart)} overlaps ${existing.jobName}'s pinned machining — both left in place, resolve manually`,
            });
          }
        }
        state.machiningOccupied.push({ start: mStart, end: mEnd, jobName: job.name, jobId: job.id });
      }
    }
    if (job.benchOverride) {
      const interval = computeOverrideInterval(job.benchOverride, job.benchDaysOverride, nominalBenchDays, holidays, job.benchOverrideUsed);
      for (const existing of state.benchOccupied) {
        if (slotsOverlap(interval.startSlot, interval.endSlot, existing.startSlot, existing.endSlot)) {
          warnings.push({
            jobId: job.id,
            jobName: job.name,
            type: "buffer_too_tight",
            message: `Bench pinned to ${fmtUK(interval.startSlot.date)} overlaps ${existing.jobName}'s pinned bench — both left in place, resolve manually`,
          });
        }
      }
      state.benchOccupied.push({ ...interval, jobName: job.name, jobId: job.id });
    }
    if (job.finishingOverride) {
      const nominalFinishDays = nominalBenchDays + impact.flatExtra;
      const interval = computeOverrideInterval(job.finishingOverride, job.finishingDaysOverride, nominalFinishDays, holidays, job.finishingOverrideUsed);
      for (const existing of state.finishingOccupied) {
        if (slotsOverlap(interval.startSlot, interval.endSlot, existing.startSlot, existing.endSlot)) {
          warnings.push({
            jobId: job.id,
            jobName: job.name,
            type: "buffer_too_tight",
            message: `Finishing pinned to ${fmtUK(interval.startSlot.date)} overlaps ${existing.jobName}'s pinned finishing — both left in place, resolve manually`,
          });
        }
      }
      state.finishingOccupied.push({ ...interval, jobName: job.name, jobId: job.id });
    }
  }

  // PASS 2: schedule every job in the existing sort order. Pinned bench/
  // finishing jobs land on their recorded interval; unpinned jobs search for
  // the earliest free slot, which naturally fills gaps between pinned blocks.
  for (const job of sorted) {
    const impact = featureImpact(job.features);
    if (totalCabinets(job) === 0 && impact.holdExtra === 0) {
      scheduled.push({ ...job, tasks: [], warning: "No cabinets entered" });
      continue;
    }

    const result = scheduleSingleJob(job, state, holidays, settings, impact);
    if (!result.machiningWasPinned && result.machiningInterval) {
      state.machiningOccupied.push({ ...result.machiningInterval, jobName: job.name, jobId: job.id });
    }
    if (!result.benchWasPinned) {
      state.benchOccupied.push({ ...result.benchInterval, jobName: job.name, jobId: job.id });
    }
    if (!result.finishWasPinned) {
      state.finishingOccupied.push({ ...result.finishingInterval, jobName: job.name, jobId: job.id });
    }
    if (result.installerBooking) {
      if (result.installer === "Team") {
        // Team install: claim all three fitters' time
        FITTERS.forEach(f => {
          state.installerSchedules[f].push({
            ...result.installerBooking,
            jobName: result.installerBooking.jobName + " (team)",
          });
        });
      } else if (state.installerSchedules[result.installer]) {
        state.installerSchedules[result.installer].push(result.installerBooking);
        // If there's a secondary fitter, claim their time too
        if (result.secondaryInstaller && state.installerSchedules[result.secondaryInstaller]) {
          state.installerSchedules[result.secondaryInstaller].push({
            ...result.installerBooking,
            jobName: result.installerBooking.jobName + " (support)",
          });
        }
      }
    }
    if (result.installBooking) {
      state.installBookings.push(result.installBooking);
    }
    if (result.vanBookings) {
      state.vanBookings.push(...result.vanBookings);
    }
    scheduled.push({
      ...job,
      tasks: result.tasks,
      benchDays: result.benchDays,
      finishDays: result.finishDays,
    });
    warnings.push(...result.warnings);
  }

  // Detect bunching: 3+ jobs whose finishing overlaps significantly in same week
  const finishingByDate = {};
  scheduled.forEach(job => {
    job.tasks?.filter(t => t.stage === "finishing").forEach(t => {
      let cur = new Date(t.start.getTime());
      while (cur < t.end) {
        const k = dayKey(cur);
        finishingByDate[k] = (finishingByDate[k] || 0) + 1;
        cur = addDays(cur, 1);
      }
    });
  });
  // Only count days that haven't happened yet — a heavy day already in the
  // past is moot, the workshop already got through it.
  const todayKeyForLoad = dayKey(new Date());
  const futureHeavyDays = Object.entries(finishingByDate)
    .filter(([k, c]) => c >= 3 && k >= todayKeyForLoad)
    .map(([k]) => k)
    .sort();
  if (futureHeavyDays.length > 0) {
    warnings.push({
      type: "load",
      message: `Heavy finishing load: ${futureHeavyDays.length} day(s) with 3+ jobs in finishing simultaneously`,
      refDate: parseISO(futureHeavyDays[0]),
    });
  }

  // Detect bench gaps caused by pinning: 2+ working days idle between
  // consecutive bench blocks. This can only happen when a pin creates a hole
  // in what would otherwise be a wall-to-wall bench queue — routine notice,
  // bell only, never auto-pops.
  {
    const sortedBench = [...state.benchOccupied].sort((a, b) => compareFractionalSlot(a.startSlot, b.startSlot));
    for (let i = 1; i < sortedBench.length; i++) {
      const prevEnd = sortedBench[i - 1].endSlot;
      const prevEndDate = prevEnd.used <= DAY_EPSILON ? prevEnd.date : addDays(prevEnd.date, 1);
      const nextStartDate = sortedBench[i].startSlot.date;
      const gap = workingDaysBetween(prevEndDate, nextStartDate, holidays);
      if (gap >= 2) {
        warnings.push({
          type: "bench_gap",
          message: `Bench gap of ${gap} working days between ${sortedBench[i - 1].jobName} and ${sortedBench[i].jobName}`,
          refDate: nextStartDate,
        });
      }
    }
  }

  // Booth runs: jobs sprayed together to save a colour changeover. Warn if
  // the grouping doesn't actually make sense — mismatched colours defeat the
  // point, and installs too far apart just delays the earlier job for no
  // reason. Routine notice, bell only, never auto-pops.
  {
    const boothGroups = {};
    scheduled.forEach(job => {
      if (job.boothRunId) {
        (boothGroups[job.boothRunId] = boothGroups[job.boothRunId] || []).push(job);
      }
    });
    Object.entries(boothGroups).forEach(([boothRunId, members]) => {
      if (members.length < 2) return;
      const installStarts = members
        .map(j => j.tasks?.find(t => t.stage === "install"))
        .filter(Boolean)
        .map(t => t.start);
      const maxD = installStarts.length
        ? new Date(Math.max(...installStarts.map(d => d.getTime())))
        : null;
      const colourKeys = new Set(members.map(j => `${j.colour?.hex || ""}|${j.colour?.name || ""}`));
      if (colourKeys.size > 1) {
        warnings.push({
          type: "booth_run_mismatch",
          message: `Booth run "${boothRunId}" pairs jobs with different colours: ${members.map(j => `${j.name} (${j.colour?.name || "no colour set"})`).join(", ")}`,
          refDate: maxD,
        });
      }
      if (installStarts.length >= 2) {
        const minD = new Date(Math.min(...installStarts.map(d => d.getTime())));
        const spreadDays = workingDaysBetween(minD, maxD, holidays);
        if (spreadDays > 14) {
          warnings.push({
            type: "booth_run_mismatch",
            message: `Booth run "${boothRunId}" installs are ${spreadDays} working days apart (${members.map(j => j.name).join(", ")}) — more than the 14-day pairing window`,
            refDate: maxD,
          });
        }
      }
    });
  }

  // Once a job's install has fully finished, its warnings are done too —
  // nothing about a completed job needs manual review, and re-surfacing it
  // (e.g. because upstream drift nudged its computed dates slightly) is just
  // noise. Doesn't touch scheduling itself, only which warnings are reported.
  // Same idea for the board-wide (no jobId) warnings above: each one carries
  // a refDate for whatever it's actually about, and anything wholly in the
  // past is dropped the same way — a bench gap or booth-run mismatch that
  // already happened isn't something to review, it's history.
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const installDoneJobIds = new Set(
    scheduled
      .filter(j => {
        const installTask = j.tasks?.find(t => t.stage === "install");
        return installTask && installTask.end <= today;
      })
      .map(j => j.id)
  );
  const liveWarnings = warnings.filter(w => {
    if (w.jobId && installDoneJobIds.has(w.jobId)) return false;
    if (w.refDate && w.refDate < today) return false;
    return true;
  });

  return { scheduled, warnings: liveWarnings, dayLayout: computeDayLayout(scheduled, holidays, settings) };
}

// Given a target install ISO date, return the Monday of that week.
function mondayOfWeek(isoDate, holidays) {
  let d = parseISO(isoDate);
  const dow = d.getDay();
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  d = addDays(d, offsetToMon);
  // If Monday is a bank holiday, roll forward to next working day
  while (isWeekend(d) || holidays.has(dayKey(d))) d = addDays(d, 1);
  return d;
}

// Count deliveries a job requires. Over 25 cabinets = 2 deliveries.
function deliveriesForJob(cabCount) {
  return cabCount > 25 ? 2 : 1;
}

// Find a suitable install start date given a target date.
// The target is interpreted as the EXACT install start day.
// If the target has a van/fitter clash with other jobs, stagger by +2 working days.
// Returns { date, installer, overflowed, movedForward }
//  - movedForward: true if we moved past the exact target due to a clash
function findInstallDayInTargetWeek(targetISO, cabCount, state, holidays, preferredFitter, fitterHolidays, isUserPick) {
  let target = parseISO(targetISO);
  // If target is a non-working day, bump to next working day (and flag)
  if (isWeekend(target) || holidays.has(dayKey(target))) {
    target = nextWorkingDay(target, holidays);
  }
  const dels = deliveriesForJob(cabCount);
  const roughInstallDays = Math.ceil(installDaysForCabinets(cabCount));

  // Build ordered list of fitters to try.
  // If the user explicitly picked a fitter, ONLY search for that fitter (don't
  // silently fall back to a different one). The scheduler will stagger the date
  // forward to find a slot where their picked fitter is free.
  // If auto / no preference, try the fitters in FITTERS order.
  const fitterOrder = [];
  if (isUserPick && preferredFitter && FITTERS.includes(preferredFitter)) {
    fitterOrder.push(preferredFitter);
  } else {
    if (preferredFitter && FITTERS.includes(preferredFitter)) fitterOrder.push(preferredFitter);
    for (const f of FITTERS) {
      if (!fitterOrder.includes(f)) fitterOrder.push(f);
    }
  }

  const hasVanClash = (candidate) => {
    let cur = new Date(candidate.getTime());
    let checked = 0;
    while (checked < dels) {
      while (isWeekend(cur) || holidays.has(dayKey(cur))) cur = addDays(cur, 1);
      const k = dayKey(cur);
      for (const v of state.vanBookings || []) {
        if (dayKey(v.date) === k && !v.isSibling) return true;
      }
      cur = addDays(cur, 1);
      checked++;
    }
    return false;
  };

  const fitterFree = (fitter, candidate) => {
    const fitterSched = state.installerSchedules[fitter] || [];
    const seq = workingDaysSeq(candidate, roughInstallDays, holidays);
    const end = addDays(seq[seq.length - 1], 1);
    for (const booked of fitterSched) {
      if (seq[0] < booked.end && end > booked.start) return false;
    }
    // Reject if fitter is on holiday during this install
    if (fitterOnHolidayDuring(fitter, seq[0], end, fitterHolidays)) return false;
    return true;
  };

  // First try the exact target date with each fitter (preferred first)
  if (!hasVanClash(target)) {
    for (const fitter of fitterOrder) {
      if (fitterFree(fitter, target)) {
        return { date: target, installer: fitter, overflowed: false, movedForward: false };
      }
    }
  }

  // Exact target clashed — stagger by +2 working days and retry
  const candidates = [];
  let c = new Date(target.getTime());
  for (let i = 0; i < 10; i++) {
    // Advance 2 working days from current
    let step = 2;
    while (step > 0) {
      c = addDays(c, 1);
      if (!isWeekend(c) && !holidays.has(dayKey(c))) step--;
    }
    candidates.push(new Date(c.getTime()));
  }

  for (const candidate of candidates) {
    if (hasVanClash(candidate)) continue;
    for (const fitter of fitterOrder) {
      if (fitterFree(fitter, candidate)) {
        return {
          date: candidate,
          installer: fitter,
          overflowed: false,
          movedForward: true,
        };
      }
    }
  }

  // Give up — return target anyway, caller will warn
  return { date: target, installer: fitterOrder[0], overflowed: true, movedForward: false };
}

// Work backwards from an install Monday to determine the machining start date.
// pipelineDays describes the length of bench/finishing/reassembly.
// Structure (backwards from install):
//   Install day D
//   ← "hold in workshop" buffer (5 working days = 1 week)
//   ← reassembly ends on day D - 5 working days
//   ← reassembly starts ~ benchDays before its end
//   ← finishing ends 1 working day before reassembly ends, starts ~ benchDays before that
//   ← bench ends 1 working day before finishing ends
//   ← machining ends 1 working day before bench starts
//   ← machining starts machiningDays before its end
// This returns the required machining start date.
//
// `bufferDaysOverride`, when given, replaces the ideal workshop buffer as
// the retreat amount — used by the finishing safety valve below, which
// needs the true "any later than this and install becomes infeasible"
// boundary (the MINIMUM buffer/dispatch gap), not the ideal one. Retreating
// from the ideal buffer would flag a job as "infeasible" the moment it eats
// into that ideal cushion at all, even with days of real slack still left
// before the actual deadline — bench's own existing forced-overlap fallback
// below intentionally keeps using the ideal buffer (unchanged, long-relied-on
// behavior), so this is opt-in per caller, not a change to the default.
function backwardFromInstall(installDate, benchDays, machiningDays, impact, holidays, settings, bufferDaysOverride) {
  const weekBuffer = bufferDaysOverride ?? (settings.workshopBufferIdealDays ?? 3);
  // Step back weekBuffer working days from install: that's the day reassembly ENDS
  let d = new Date(installDate.getTime());
  let stepped = 0;
  while (stepped < weekBuffer) {
    d = addDays(d, -1);
    if (!isWeekend(d) && !holidays.has(dayKey(d))) stepped++;
  }
  // d is now the reassembly-end date. Reassembly takes benchDays (fractional,
  // at bench's own pace) — retreat that far using the same fractional-day
  // stepping the real schedule uses, so this stays exact instead of
  // approximating fractional days as whole ones.
  const reassemblyEndDate = d;
  const reassemblyStart = retreatFractionalDay({ date: d, used: 0 }, benchDays, holidays).date;
  // Reassembly starts 1 working day after finishing starts → finishing starts 1 WD earlier
  let finishStart = reassemblyStart;
  finishStart = addDays(finishStart, -1);
  while (isWeekend(finishStart) || holidays.has(dayKey(finishStart))) finishStart = addDays(finishStart, -1);
  // Finishing starts 1 WD after bench starts → bench starts 1 WD earlier
  let benchStart = addDays(finishStart, -1);
  while (isWeekend(benchStart) || holidays.has(dayKey(benchStart))) benchStart = addDays(benchStart, -1);
  // Machining ends ON benchStart (bench starts nextWorkingDay after machiningEnd,
  // so machiningEnd = benchStart - 1 working day)
  let machiningEnd = addDays(benchStart, -1);
  while (isWeekend(machiningEnd) || holidays.has(dayKey(machiningEnd))) machiningEnd = addDays(machiningEnd, -1);
  // Machining spans machiningDays ending on machiningEnd, so start = machiningEnd - (machiningDays - 1) WD
  let machiningStart = machiningEnd;
  let back = machiningDays - 1;
  while (back > 0) {
    machiningStart = addDays(machiningStart, -1);
    if (!isWeekend(machiningStart) && !holidays.has(dayKey(machiningStart))) back--;
  }
  // Account for hold/wait days at start (subtract further back)
  if (impact.holdExtra > 0) {
    let h = impact.holdExtra;
    while (h > 0) {
      machiningStart = addDays(machiningStart, -1);
      if (!isWeekend(machiningStart) && !holidays.has(dayKey(machiningStart))) h--;
    }
  }
  return { machiningStart, benchStart, finishStart };
}

// Schedule a single job into the current state. Returns the tasks and updated state.
// Used by both scheduleJobs (real schedule) and the What-If tool (hypothetical).
function scheduleSingleJob(job, state, holidays, settings, impact, opts = {}) {
  const benchDays = benchDaysForJob(job);
  const finishDays = benchDays + impact.flatExtra;
  const warnings = [];
  const tasks = [];

  // If the job has a target install date, treat it as the EXACT install start day.
  // We pin install to that date (or the nearest available working day) and work
  // backwards through the pipeline to determine machining start.
  let pinnedInstallDate = null;
  let pinnedInstaller = null;
  let targetOverflowWarning = null;

  if (job.installOverride) {
    // Drag-set override: pin to the EXACT date the user dropped on.
    // No stagger, no shifting. Production reflows around this date.
    // If there's a van or fitter clash, just warn — the user picked this date deliberately.
    let exactDate = parseISO(job.installOverride);
    // Only nudge if landed on a non-working day (weekend / bank holiday)
    if (isWeekend(exactDate) || holidays.has(dayKey(exactDate))) {
      const nudged = nextWorkingDay(exactDate, holidays);
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "target_stagger",
        message: `Install date ${fmtUK(job.installOverride)} is a non-working day — nudged to ${fmtUK(nudged)}`,
      });
      exactDate = nudged;
    }
    pinnedInstallDate = exactDate;
    // Pick a fitter: user's choice if set, otherwise Steve as default. Don't reassign for clashes.
    pinnedInstaller = (job.installer && FITTERS.includes(job.installer))
      ? job.installer
      : "Steve";

    // Check for van/fitter clashes and warn (but don't move the date)
    const cabCount = totalCabinets(job);
    const installDur = Math.ceil(
      (job.installDaysOverride && job.installDaysOverride > 0)
        ? job.installDaysOverride
        : installDaysForCabinets(cabCount)
    );
    const proposedSeq = workingDaysSeq(exactDate, installDur, holidays);
    const propEnd = addDays(proposedSeq[proposedSeq.length - 1], 1);
    // Van conflict?
    const dels = deliveriesForJob(cabCount);
    let vanClash = null;
    // Van clash check should use the actual delivery date, not the install date.
    // If user set a custom deliveryDate, check from there; otherwise check from install start.
    let vanCheckStart;
    if (job.deliveryDate) {
      const parsed = parseISO(job.deliveryDate);
      vanCheckStart = (isWeekend(parsed) || holidays.has(dayKey(parsed)))
        ? nextWorkingDay(parsed, holidays)
        : parsed;
    } else {
      vanCheckStart = exactDate;
    }
    let vanCur = new Date(vanCheckStart.getTime());
    let dChecked = 0;
    while (dChecked < dels && !vanClash) {
      while (isWeekend(vanCur) || holidays.has(dayKey(vanCur))) vanCur = addDays(vanCur, 1);
      const k = dayKey(vanCur);
      for (const v of state.vanBookings || []) {
        if (dayKey(v.date) === k && !v.isSibling && v.customer !== customerFromJobName(job.name)) {
          vanClash = v;
          break;
        }
      }
      vanCur = addDays(vanCur, 1);
      dChecked++;
    }
    if (vanClash) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "installer_conflict",
        message: `Van clash on ${fmtUK(vanCheckStart)} with ${vanClash.jobName}`,
      });
    }
    // Fitter conflict?
    const fitterSched = state.installerSchedules[pinnedInstaller] || [];
    for (const booked of fitterSched) {
      if (proposedSeq[0] < booked.end && propEnd > booked.start) {
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "installer_conflict",
          message: `${pinnedInstaller} already booked on ${fmtUK(booked.start)} for ${booked.jobName} — overlap`,
        });
        break;
      }
    }
  } else if (job.targetInstallWeek) {
    // Form-set target: softer commitment — scheduler may stagger by +2 WD if there's
    // a clash, since the user typed a date but expects the system to find a good slot.
    const jobCabs = totalCabinets(job);
    const candidateFitter = (job.installer && FITTERS.includes(job.installer))
      ? job.installer
      : null;
    const isUserPick = !!candidateFitter && job.installer !== "auto";
    const slot = findInstallDayInTargetWeek(
      job.targetInstallWeek, jobCabs, state, holidays, candidateFitter, settings.fitterHolidays, isUserPick
    );
    pinnedInstallDate = slot.date;
    pinnedInstaller = slot.installer;
    if (slot.movedForward) {
      targetOverflowWarning = `Target ${fmtUK(job.targetInstallWeek)} clashed with another install — moved to ${fmtUK(slot.date)}`;
    } else if (slot.overflowed) {
      targetOverflowWarning = `Target ${fmtUK(job.targetInstallWeek)} not achievable — scheduled for ${fmtUK(slot.date)} as fallback`;
    }
  }

  // Machining start derives from the bench start (machining runs in parallel,
  // starting 3 working days before bench). Computed AFTER bench is positioned —
  // see the machining block further down. Here we just leave a placeholder.
  // A newly added job is placed from the day it was added, never back in a gap
  // left in the past (settings.startDate sits months back, and finished jobs
  // leave free bench days there). Older jobs have no addedAt: unchanged.
  const jobStartISO = (job.addedAt && job.addedAt > settings.startDate) ? job.addedAt : settings.startDate;
  let machiningStart = nextWorkingDay(parseISO(jobStartISO), holidays);
  if (job.manualStart) {
    machiningStart = nextWorkingDay(parseISO(job.manualStart), holidays);
  }

  let curStart = machiningStart;

  // Hold/wait at the start (from features) — sits before everything else
  if (impact.holdExtra > 0) {
    const holdSeq = workingDaysSeq(curStart, impact.holdExtra, holidays);
    tasks.push({
      stage: "buffer",
      start: holdSeq[0],
      end: addDays(holdSeq[holdSeq.length - 1], 1),
      days: impact.holdExtra,
    });
    curStart = addDays(holdSeq[holdSeq.length - 1], 1);
    curStart = nextWorkingDay(curStart, holidays);
  }

  // Bench - the constrained shared resource. Pinned jobs (job.benchOverride)
  // land on their fixed interval regardless of what else is going on.
  //
  // Everyone else claims the EARLIEST free slot by default — that's the safe,
  // predictable behaviour, and it's what keeps every job's workshop buffer as
  // generous as possible. The one exception: a job with a deadline that's
  // MONTHS away doesn't need to claim near-term capacity just because it's
  // next in the queue — that's capacity more urgent or flexible work could
  // use. So we only defer to a backward/just-in-time slot when the job has
  // SUBSTANTIAL slack (comfortably more than the ideal buffer needs); a job
  // with only a few days of slack stays on the safe ASAP path unchanged,
  // since eating into a small buffer for no real benefit just makes targets
  // more fragile.
  const benchWasPinned = !!job.benchOverride;
  // Date and duration overrides are independent — a resize-only drag sets
  // benchDaysOverride with no benchOverride date, and must still apply.
  const benchActualDays = (job.benchDaysOverride && job.benchDaysOverride > 0)
    ? job.benchDaysOverride
    : benchDays;
  let earliestBenchSlot = { date: parseISO(settings.startDate), used: 0 };
  if (jobStartISO !== settings.startDate) {
    // Machining and bench prep run BEFORE bench, so bench can't start until
    // they have fitted in after the day the job was added.
    const cabs = totalCabinets(job);
    const leadDays = job.machiningOverride ? 0
      : (job.machiningDaysOverride && job.machiningDaysOverride > 0) ? job.machiningDaysOverride
      : (cabs < 9) ? Math.max(1, Math.ceil(benchDays))
      : Math.max(Math.ceil(benchDays), job.machiningDays || 0);
    earliestBenchSlot = { date: workingDaysSeq(nextWorkingDay(parseISO(jobStartISO), holidays), leadDays + 1, holidays)[leadDays], used: 0 };
  }
  const SLACK_THRESHOLD_WORKING_DAYS = 15; // ~3 working weeks before deferral kicks in
  let benchStartSlot, benchEndSlot;
  if (benchWasPinned) {
    const interval = computeOverrideInterval(job.benchOverride, job.benchDaysOverride, benchDays, holidays, job.benchOverrideUsed);
    benchStartSlot = interval.startSlot;
    benchEndSlot = interval.endSlot;
  } else {
    // A manually-ranked job's ASAP search starts at the LATER of (a) where
    // its own rank places it on the calendar and (b) the back of the
    // priority queue so far (wherever the last ranked job's bench ended)
    // — never at settings.startDate the way an unranked job's does.
    // Searching from the very beginning would just find the first free
    // gap anywhere in the whole year regardless of how "delayed" this
    // job's rank actually is, which defeats "delay this job, let others
    // fall forward" outright — a lone delayed job would still grab
    // whatever early capacity happens to be free. Unranked jobs are
    // completely unaffected by any of this.
    let searchFrom = earliestBenchSlot;
    if (job.priorityRank != null) {
      const rankSlot = { date: new Date(job.priorityRank), used: 0 };
      if (compareFractionalSlot(rankSlot, searchFrom) > 0) searchFrom = rankSlot;
      if (state.rankedBenchFrontier && compareFractionalSlot(state.rankedBenchFrontier, searchFrom) > 0) {
        searchFrom = state.rankedBenchFrontier;
      }
    }
    const asapSlot = findFreeBenchSlot(searchFrom, benchActualDays, state.benchOccupied, holidays);
    benchStartSlot = asapSlot;
    if (pinnedInstallDate) {
      const { benchStart: latestBenchStartDate } = backwardFromInstall(
        pinnedInstallDate, benchDays, job.machiningDays || 1, impact, holidays, settings
      );
      let desiredLatestBenchStart = { date: latestBenchStartDate, used: 0 };
      // Clamp to the earliest the schedule can start at all. If the deadline
      // implies starting before that, forcing a slot doesn't help — that's
      // not a capacity fight with other jobs, it's genuinely not enough
      // calendar time between now and the date no matter what, and
      // install-feasibility (further down) already handles that properly by
      // nudging the install date forward with its own clear warning.
      const clampedToStart = compareFractionalSlot(desiredLatestBenchStart, earliestBenchSlot) < 0;
      if (clampedToStart) desiredLatestBenchStart = earliestBenchSlot;
      if (!clampedToStart && compareFractionalSlot(asapSlot, desiredLatestBenchStart) > 0) {
        // The install date is the fixed commitment — the earliest genuinely
        // FREE bench slot already lands after the point production needs to
        // have started to hit it, which means there's no free capacity left
        // in time at all (searching further back would just walk into the
        // same wall-to-wall occupancy). Pin bench directly to the latest
        // position that can still make the date, the same way a manual pin
        // would — even if that overlaps another job's bench time — rather
        // than silently letting the install date drift out to whenever
        // capacity happens to next be free. Loudly warn instead.
        benchStartSlot = desiredLatestBenchStart;
        const forcedEnd = advanceFractionalDay(desiredLatestBenchStart, benchActualDays, holidays);
        for (const existing of state.benchOccupied) {
          if (slotsOverlap(desiredLatestBenchStart, forcedEnd, existing.startSlot, existing.endSlot)) {
            warnings.push({
              jobId: job.id,
              jobName: job.name,
              type: "buffer_too_tight",
              message: `Bench doesn't fit before the ${fmtUK(pinnedInstallDate)} install target without overlapping ${existing.jobName}'s bench — scheduled anyway to protect the install date, review capacity`,
            });
          }
        }
      } else if (job.priorityRank == null) {
        // Only jobs still on the deadline-driven auto-flow get deferred
        // toward their own install date when there's slack — a manually
        // ranked job (dragged in the Gantt) stays at its ASAP slot instead,
        // chaining immediately behind whatever's ahead of it in the
        // priority queue rather than floating off toward its own deadline.
        // That's the whole point of dragging it: it moves up the schedule
        // to run right after the last bench slot, not just "sometime before
        // install."
        const slackWorkingDays = workingDaysBetween(asapSlot.date, desiredLatestBenchStart.date, holidays);
        if (slackWorkingDays >= SLACK_THRESHOLD_WORKING_DAYS) {
          const latestSlot = findLatestFreeBenchSlot(desiredLatestBenchStart, benchActualDays, state.benchOccupied, holidays);
          // Only actually defer if the backward search landed later than ASAP —
          // if congestion pushed it back to (or before) the ASAP slot anyway,
          // there's no benefit, just use ASAP.
          if (compareFractionalSlot(latestSlot, asapSlot) > 0) {
            benchStartSlot = latestSlot;
          }
        }
      }
    }
  }
  benchEndSlot = advanceFractionalDay(benchStartSlot, benchActualDays, holidays);
  if (job.priorityRank != null && (!state.rankedBenchFrontier || compareFractionalSlot(benchEndSlot, state.rankedBenchFrontier) > 0)) {
    state.rankedBenchFrontier = benchEndSlot;
  }
  const benchInterval = { startSlot: benchStartSlot, endSlot: benchEndSlot };
  tasks.push({
    stage: "bench",
    start: benchStartSlot.date,
    end: addDays(benchEndSlot.date, benchEndSlot.used <= DAY_EPSILON ? 0 : 1),
    startSlot: benchStartSlot,
    endSlot: benchEndSlot,
    days: benchActualDays,
    isOverridden: !!(job.benchOverride || (job.benchDaysOverride && job.benchDaysOverride > 0)),
  });

  // Machining - starts 3 working days BEFORE bench start, runs in parallel.
  // Duration rule:
  //   - Jobs under 9 cabinets: machining = bench duration (rounded up to whole days)
  //     — tiny jobs don't need a separate machining run, just match bench
  //   - Jobs 9+ cabinets: max(bench days rounded up, machining days field)
  //
  // Both start date and duration can be MANUALLY OVERRIDDEN via:
  //   job.machiningOverride (ISO date) — explicit start date
  //   job.machiningDaysOverride (number) — explicit duration in days
  // When set, the auto-calc is replaced. Bench stays where it is regardless.
  const cabCountForMach = totalCabinets(job);
  const autoMachDays = (cabCountForMach < 9)
    ? Math.max(1, Math.ceil(benchDays))
    : Math.max(Math.ceil(benchDays), job.machiningDays || 0);
  const machDays = (job.machiningDaysOverride && job.machiningDaysOverride > 0)
    ? job.machiningDaysOverride
    : autoMachDays;

  // CNC cutting and bench prep (frame/door/drawer making) are different
  // work done by different hands, not one continuous block — cncDays is
  // everything but the last day, which is always exactly the prep day.
  const cncDays = Math.max(0, machDays - 1);
  const machiningWasPinned = !!job.machiningOverride;
  let machiningStartActual, machiningEnd, cncStart = null, cncEnd = null, prepDay;

  if (machiningWasPinned) {
    // Dragged/pinned: lands exactly where dropped, one contiguous block —
    // same as every other manually-positioned stage. Last day is prep.
    const parsed = parseISO(job.machiningOverride);
    machiningStartActual = (isWeekend(parsed) || holidays.has(dayKey(parsed)))
      ? nextWorkingDay(parsed, holidays)
      : parsed;
    const machiningSeq = workingDaysSeq(machiningStartActual, machDays, holidays);
    machiningEnd = addDays(machiningSeq[machiningSeq.length - 1], 1);
    prepDay = machiningSeq[machiningSeq.length - 1];
    if (cncDays > 0) {
      cncStart = machiningStartActual;
      cncEnd = addDays(machiningSeq[cncDays - 1], 1);
    }
  } else {
    // Auto: bench prep is always the working day right before THIS job's
    // own bench start — "bench prep is the cabinets for tomorrow's bench" —
    // independent of every other job.
    prepDay = addDays(benchStartSlot.date, -1);
    while (isWeekend(prepDay) || holidays.has(dayKey(prepDay))) {
      prepDay = addDays(prepDay, -1);
    }

    // The machining CELL itself is a fixed-width nominal block (machDays
    // working days) ending at prepDay — same as every other stage. It never
    // stretches or shrinks on screen based on how busy the CNC line actually
    // is; that congestion is tracked separately below, purely to warn when
    // the line can't keep pace, never to resize what's shown on the calendar.
    let nominalStart = prepDay;
    for (let i = 1; i < machDays; i++) {
      nominalStart = addDays(nominalStart, -1);
      while (isWeekend(nominalStart) || holidays.has(dayKey(nominalStart))) {
        nominalStart = addDays(nominalStart, -1);
      }
    }
    machiningStartActual = nominalStart;
    machiningEnd = addDays(prepDay, 1);

    // Separately (not used for the cell's position): where would this job's
    // cutting actually land if the CNC line were a strict first-come queue?
    // Only feeds the "CNC queue is running behind" warning below.
    if (cncDays > 0) {
      const earliestMach = nextWorkingDay(parseISO(jobStartISO), holidays);
      cncStart = findFreeMachiningSlot(earliestMach, cncDays, state.machiningOccupied, holidays);
      const cncSeq = workingDaysSeq(cncStart, cncDays, holidays);
      cncEnd = addDays(cncSeq[cncSeq.length - 1], 1);
    }
  }

  // Sanity warning: flag it if machining and bench are genuinely out of
  // order. Same physical problem can be caused from either side — machining
  // pinned too late, or bench pinned too early — so check both, but only
  // warn once. Auto jobs' prep day is always valid relative to bench by
  // construction, so this only ever fires for a manual pin on one side.
  //
  // When machining itself was pinned, that's a human's judgement call on
  // how the two stages actually overlap in practice (a quick job can be cut
  // and benched the same day) — same as the finishing→bench and
  // reassembly→finishing checks below, only the actual START is compared,
  // not the formula's full multi-day estimate. Only a genuine inversion
  // (bench already underway before machining even began) is worth flagging.
  // When machining is auto-calculated instead, its computed end date IS the
  // system's own estimate, so a bench pin landing before that estimate
  // finishes is still worth a warning.
  if (machiningWasPinned) {
    if (machiningStartActual > benchStartSlot.date) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "buffer_too_tight",
        message: `Machining pinned to start ${fmtUK(machiningStartActual)} but bench already starts ${fmtUK(benchStartSlot.date)} — production order broken`,
      });
    }
  } else if (benchWasPinned && machiningEnd > benchStartSlot.date) {
    warnings.push({
      jobId: job.id,
      jobName: job.name,
      type: "buffer_too_tight",
      message: `Bench pinned to start ${fmtUK(benchStartSlot.date)} but machining doesn't finish until ${fmtUK(addDays(machiningEnd, -1))} — production order broken`,
    });
  }
  // Auto jobs with a real cutting portion: the CNC line is its own
  // independent queue now, so on a congested line it's genuinely possible
  // for cutting to still be running when this job's own prep day arrives —
  // flag it rather than silently showing prep as ready when it isn't.
  if (!machiningWasPinned && cncDays > 0 && cncEnd > prepDay) {
    warnings.push({
      jobId: job.id,
      jobName: job.name,
      type: "buffer_too_tight",
      message: `CNC cutting doesn't finish until ${fmtUK(addDays(cncEnd, -1))} but prep is due ${fmtUK(prepDay)} — CNC queue is running behind, review manually`,
    });
  }

  tasks.push({
    stage: "machining",
    start: machiningStartActual,
    end: machiningEnd,
    days: machDays,
    cncDays,
    cncStart,
    prepDay,
    isOverridden: !!(job.machiningOverride || (job.machiningDaysOverride && job.machiningDaysOverride > 0)),
  });

  // Finishing - desired start is 1 working day after bench begins, half-slot
  // precision. The "1 day after bench starts" rule means: finishing AM-slot
  // starts the working day after the day bench began. So if bench starts Mon
  // AM, finishing starts Tue AM — unless finishing capacity (state.finishingOccupied)
  // is busy there, in which case it's pushed forward to the next free slot.
  // Pinned jobs (job.finishingOverride) land on their fixed interval instead.
  const finishWasPinned = !!job.finishingOverride;
  // Date and duration overrides are independent — a resize-only drag sets
  // finishingDaysOverride with no finishingOverride date, and must still apply.
  const finishActualDays = (job.finishingDaysOverride && job.finishingDaysOverride > 0)
    ? job.finishingDaysOverride
    : finishDays;
  const desiredFinishStart = {
    date: nextWorkingDay(addDays(benchStartSlot.date, 1), holidays),
    used: 0,
  };
  let finishStartSlot, finishEndSlot;
  let finishingPushed = false;
  if (finishWasPinned) {
    const interval = computeOverrideInterval(job.finishingOverride, job.finishingDaysOverride, finishDays, holidays, job.finishingOverrideUsed);
    finishStartSlot = interval.startSlot;
    finishEndSlot = interval.endSlot;
    if (compareFractionalSlot(finishStartSlot, benchStartSlot) < 0) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "buffer_too_tight",
        message: `Finishing pinned to ${fmtUK(finishStartSlot.date)} but bench doesn't start until ${fmtUK(benchStartSlot.date)} — production order broken`,
      });
    }
  } else {
    const asapFinishSlot = findFreeBenchSlot(desiredFinishStart, finishActualDays, state.finishingOccupied, holidays);
    finishStartSlot = asapFinishSlot;
    // Same safety valve bench already has above: if every other job's
    // pinned finishing time is booked wall-to-wall with no gap, the free-slot
    // search can walk arbitrarily far into the future looking for one —
    // silently blowing the install date out by months instead of just a few
    // days. Never search further than the point that would make this job's
    // OWN install date infeasible anyway; beyond that, force the fit at the
    // latest position that still protects install, overlapping if it must,
    // with a loud warning — exactly like bench's forced-overlap fallback.
    if (pinnedInstallDate) {
      // The true "any later and install can't be hit" boundary uses the
      // MINIMUM buffer (same figures earliestFeasible uses below for the
      // install-nudge check), not the ideal one — see backwardFromInstall's
      // bufferDaysOverride comment.
      const minFeasibleBuffer = Math.max(settings.dispatchGapDays ?? 1, settings.workshopBufferMinDays ?? 1);
      const { finishStart: latestFinishStartDate } = backwardFromInstall(
        pinnedInstallDate, benchDays, job.machiningDays || 1, impact, holidays, settings, minFeasibleBuffer
      );
      let desiredLatestFinishStart = { date: latestFinishStartDate, used: 0 };
      // Clamp to the earliest finishing can start at all — right after
      // bench begins. If the deadline implies starting before that, forcing
      // a slot doesn't help; install-feasibility further down already nudges
      // the install date forward with its own clear warning in that case.
      const clampedToStart = compareFractionalSlot(desiredLatestFinishStart, desiredFinishStart) < 0;
      if (clampedToStart) desiredLatestFinishStart = desiredFinishStart;
      if (!clampedToStart && compareFractionalSlot(asapFinishSlot, desiredLatestFinishStart) > 0) {
        finishStartSlot = desiredLatestFinishStart;
        const forcedEnd = advanceFractionalDay(desiredLatestFinishStart, finishActualDays, holidays);
        for (const existing of state.finishingOccupied) {
          if (slotsOverlap(desiredLatestFinishStart, forcedEnd, existing.startSlot, existing.endSlot)) {
            warnings.push({
              jobId: job.id,
              jobName: job.name,
              type: "buffer_too_tight",
              message: `Finishing doesn't fit before the ${fmtUK(pinnedInstallDate)} install target without overlapping ${existing.jobName}'s finishing — scheduled anyway to protect the install date, review capacity`,
            });
          }
        }
      } else if (compareFractionalSlot(asapFinishSlot, desiredFinishStart) > 0) {
        finishingPushed = true;
        if (dayKey(asapFinishSlot.date) !== dayKey(desiredFinishStart.date)) {
          warnings.push({
            jobId: job.id,
            jobName: job.name,
            type: "bunching",
            message: `Finishing capacity overlap: pushed back from ${fmtUK(desiredFinishStart.date)} to ${fmtUK(asapFinishSlot.date)}`,
          });
        }
      }
    } else if (compareFractionalSlot(asapFinishSlot, desiredFinishStart) > 0) {
      finishingPushed = true;
      if (dayKey(asapFinishSlot.date) !== dayKey(desiredFinishStart.date)) {
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "bunching",
          message: `Finishing capacity overlap: pushed back from ${fmtUK(desiredFinishStart.date)} to ${fmtUK(asapFinishSlot.date)}`,
        });
      }
    }
    finishEndSlot = advanceFractionalDay(finishStartSlot, finishActualDays, holidays);
  }
  const finishingInterval = { startSlot: finishStartSlot, endSlot: finishEndSlot };
  tasks.push({
    stage: "finishing",
    start: finishStartSlot.date,
    end: addDays(finishEndSlot.date, finishEndSlot.used <= DAY_EPSILON ? 0 : 1),
    startSlot: finishStartSlot,
    endSlot: finishEndSlot,
    days: finishActualDays,
    isOverridden: !!(job.finishingOverride || (job.finishingDaysOverride && job.finishingDaysOverride > 0)),
  });

  // Re-assembly - starts 1 day after finishing starts, runs at the same pace
  // as bench (its nominal, cabinet-based length — not whatever bench's own
  // override says). Has its own capacity (parallel resource, doesn't gate on
  // others), so unlike bench/finishing there's no shared occupied-interval
  // search — pinning just fixes this one job's own reassembly in place.
  const reassemblyWasPinned = !!job.reassemblyOverride;
  // Date and duration overrides are independent — a resize-only drag sets
  // reassemblyDaysOverride with no reassemblyOverride date, and must still apply.
  const reassemblyActualDays = (job.reassemblyDaysOverride && job.reassemblyDaysOverride > 0)
    ? job.reassemblyDaysOverride
    : benchDays;
  const desiredReassemblyStart = {
    date: nextWorkingDay(addDays(finishStartSlot.date, 1), holidays),
    used: 0,
  };
  let reassemblyStartSlot, reassemblyEndSlot;
  if (reassemblyWasPinned) {
    const interval = computeOverrideInterval(job.reassemblyOverride, job.reassemblyDaysOverride, benchDays, holidays, job.reassemblyOverrideUsed);
    reassemblyStartSlot = interval.startSlot;
    reassemblyEndSlot = interval.endSlot;
    if (compareFractionalSlot(reassemblyStartSlot, finishStartSlot) < 0) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "buffer_too_tight",
        message: `Re-assembly pinned to ${fmtUK(reassemblyStartSlot.date)} but finishing doesn't start until ${fmtUK(finishStartSlot.date)} — production order broken`,
      });
    }
  } else {
    reassemblyStartSlot = desiredReassemblyStart;
    reassemblyEndSlot = advanceFractionalDay(reassemblyStartSlot, reassemblyActualDays, holidays);
  }
  // The "fully fitted" date is when re-assembly ends — used as anchor for install
  const reassemblyEndDate = reassemblyEndSlot.used <= DAY_EPSILON
    ? reassemblyEndSlot.date            // ended at end of previous day, so this is the next day
    : addDays(reassemblyEndSlot.date, 1); // still occupies part of this day, so next day is when it's complete
  tasks.push({
    stage: "reassembly",
    start: reassemblyStartSlot.date,
    end: addDays(reassemblyEndSlot.date, reassemblyEndSlot.used <= DAY_EPSILON ? 0 : 1),
    startSlot: reassemblyStartSlot,
    endSlot: reassemblyEndSlot,
    days: reassemblyActualDays,
    isOverridden: !!(job.reassemblyOverride || (job.reassemblyDaysOverride && job.reassemblyDaysOverride > 0)),
  });

  // Cabinet install - starts after re-assembly is done.
  // Two cases:
  //   TARGETED: install date = max(target date, reassembly end + minimum buffer)
  //     If production can finish on time, install hits the target. If production
  //     runs late, install gets pushed back to the soonest feasible date and a
  //     warning fires. (We never install earlier than the customer's promised date.)
  //   NON-TARGETED: install date = reassembly end + ideal buffer (3 days)
  const dispatchGap = settings.dispatchGapDays ?? 1;
  const workshopBufferIdeal = settings.workshopBufferIdealDays ?? 3;
  const workshopBufferMin = settings.workshopBufferMinDays ?? 1;

  // If finishing and/or reassembly were pinned to dates earlier than this
  // job's own bench actually landed (a stale pin, or bench pushed out by
  // congestion after the pin was set — see the "production order broken"
  // warnings above), reassemblyEndDate is not trustworthy as "when
  // production is really done": it reflects the stale pin, not reality.
  // Recompute what reassembly's earliest completion would be if it flowed
  // naturally from bench's TRUE position, and never let install feasibility
  // trust a date earlier than that. This never touches the finishing/
  // reassembly CELLS themselves (they stay exactly where pinned) — it only
  // affects how early install is allowed to be considered feasible. For any
  // job whose chain is already consistent, chainImpliedReassemblyEnd is
  // always <= the real reassemblyEndDate, so this is a no-op.
  const chainFinishStart = nextWorkingDay(addDays(benchStartSlot.date, 1), holidays);
  const chainReassemblyStart = nextWorkingDay(addDays(chainFinishStart, 1), holidays);
  const chainReassemblyEndSlot = advanceFractionalDay({ date: chainReassemblyStart, used: 0 }, benchDays, holidays);
  const chainImpliedReassemblyEnd = chainReassemblyEndSlot.used <= DAY_EPSILON
    ? chainReassemblyEndSlot.date
    : addDays(chainReassemblyEndSlot.date, 1);
  const effectiveReassemblyEndDate = chainImpliedReassemblyEnd > reassemblyEndDate
    ? chainImpliedReassemblyEnd
    : reassemblyEndDate;

  // Earliest feasible install date = reassembly end + minimum buffer (working days)
  let earliestFeasible = nextWorkingDay(effectiveReassemblyEndDate, holidays);
  for (let i = 0; i < Math.max(dispatchGap, workshopBufferMin); i++) {
    earliestFeasible = addDays(earliestFeasible, 1);
    earliestFeasible = nextWorkingDay(earliestFeasible, holidays);
  }

  let earliestInstallStart;
  if (job.installOverride) {
    // Drag-overridden install: lands EXACTLY where the user put it, always.
    // It used to be nudged forward when production finished after it, which
    // meant an install bar couldn't be dragged earlier than production, and
    // dragging bench/finishing/re-assembly later silently pushed the install
    // out with it. A manual placement is the user's call (and the install
    // date is the customer commitment production answers to, never the
    // other way round), so it stays put and the clash is flagged instead.
    earliestInstallStart = pinnedInstallDate;
    if (pinnedInstallDate < earliestFeasible) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "install_early",
        message: `Install ${fmtUK(pinnedInstallDate)} is before production finishes (${fmtUK(effectiveReassemblyEndDate)}) — left where you put it`,
      });
    }
  } else if (pinnedInstallDate) {
    // Form-typed target (softer commitment): honour unless production can't finish in time.
    if (pinnedInstallDate >= earliestFeasible) {
      earliestInstallStart = pinnedInstallDate;
    } else {
      // Target unreachable — production runs past it. Push install to earliest feasible.
      earliestInstallStart = earliestFeasible;
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "target_unreachable",
        message: `Target ${fmtUK(pinnedInstallDate)} can't be hit — production finishes ${fmtUK(effectiveReassemblyEndDate)}, earliest install ${fmtUK(earliestFeasible)}`,
      });
    }
    if (targetOverflowWarning) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "target_stagger",
        message: targetOverflowWarning,
      });
    }
  } else {
    // Non-targeted: install = reassembly end + ideal workshop buffer.
    earliestInstallStart = nextWorkingDay(effectiveReassemblyEndDate, holidays);
    const bufferDays = Math.max(dispatchGap, workshopBufferIdeal);
    for (let i = 0; i < bufferDays; i++) {
      earliestInstallStart = addDays(earliestInstallStart, 1);
      earliestInstallStart = nextWorkingDay(earliestInstallStart, holidays);
    }
  }

  // Determine install duration using the cabinet-count formula.
  // This can be overridden per job later if needed.
  const jobCabCount = totalCabinets(job);
  let installDays = (job.installDaysOverride && job.installDaysOverride > 0)
    ? job.installDaysOverride
    : installDaysForCabinets(jobCabCount);

  // Customer-sibling detection: if an already-scheduled job shares this customer
  // name, run them on site in parallel. We deliberately match on customer alone
  // (not week) because the sibling's install date becomes the anchor.
  // This handles cases like "Smith Kitchen" and "Smith Utility" — we want both
  // fitted at the same time, even if one would naturally be ready earlier.
  const customer = customerFromJobName(job.name);
  let sibling = null;
  // Drag-overridden or locked jobs are deliberate standalone installs — never
  // auto-pair them with another customer's room. The user has positioned this
  // install themselves and expects it to land exactly where they put it.
  const skipSiblingPairing = !!job.installOverride || !!job.locked;
  if (customer && !skipSiblingPairing) {
    // Find the most recent sibling (in case there are multiple)
    for (const s of state.installBookings || []) {
      if (s.customer === customer) {
        if (!sibling || s.start > sibling.start) sibling = s;
      }
    }
    // Only treat as sibling if production pipeline finished before sibling's install
    // (otherwise this job is so big it needs its own week)
    if (sibling && earliestInstallStart > sibling.start) {
      // Check: is earliest install within say 2 weeks of sibling's install?
      const daysBetween = diffDays(earliestInstallStart, sibling.start);
      if (daysBetween > 14) {
        sibling = null; // too far apart, treat as separate
      }
    }
  }

  // Determine primary candidate fitter from user selection or auto-assign
  // Rules: Steve is lead (preferred), Thompson is second.
  // "auto" or empty → pick best available; otherwise respect user choice.
  // Team installs: all fitters on site — skip the per-fitter logic.
  const userPick = job.installer;
  const isAuto = !userPick || userPick === "auto";
  const isTeam = !!job.teamInstall;
  let installer;

  if (isTeam) {
    // Team install: all fitters on site. Use a special installer label so
    // the rest of the pipeline knows this is a team booking. Skip sibling
    // and auto-assign logic.
    installer = "Team";
  } else if (userPick === "Chris" && dayKey(earliestInstallStart) >= dayKey(new Date())) {
    // Chris no longer installs. Job data may still have him from before —
    // for anything not yet installed, reassign to Luke (his replacement)
    // rather than crash or silently drop the job's
    // fitter, and flag it loudly so it gets a deliberate human review rather
    // than staying on Steve by accident. A job that's ALREADY been installed
    // by him is real history, not something to rewrite — see the
    // `userPick === "Chris"` pass-through below, which leaves it alone.
    installer = "Luke";
    warnings.push({
      jobId: job.id,
      jobName: job.name,
      type: "installer",
      message: `Chris no longer installs — reassigned to Luke, please review`,
    });
  } else if (userPick === "Chris") {
    // Already installed historically — leave the record as Chris, it's fact.
    installer = "Chris";
  } else if (userPick && NON_FITTERS.includes(userPick)) {
    // Non-fitter explicitly chosen (e.g. Callum) — reassign with warning
    installer = "Steve";
    warnings.push({
      jobId: job.id,
      jobName: job.name,
      type: "installer",
      message: `${userPick} is not a fitter — auto-assigned`,
    });
  } else if (pinnedInstaller && (isAuto || pinnedInstaller === userPick)) {
    // Use the fitter that the target-week slot finder picked
    installer = pinnedInstaller;
  } else if (isAuto) {
    // Auto-assign: try Steve, then Thompson.
    installer = null; // decided below based on availability
  } else if (FITTERS.includes(userPick)) {
    installer = userPick;
  } else {
    installer = "Steve";
  }

  let proposedStart = earliestInstallStart;

  if (isTeam) {
    // Team install: all fitters on site. No sibling pairing, no per-fitter
    // auto-assign — the install just claims its date for all three fitters.
    // Date comes from earliestInstallStart (or pinned override).
  } else if (sibling) {
    // Run in parallel with the sibling: start on the same day.
    proposedStart = sibling.start;

    // Rule: NEVER override the user's deliberate fitter pick. If the user
    // explicitly chose a fitter for this job, respect it absolutely — even if
    // it conflicts with the sibling.
    if (isAuto) {
      // No user pick: auto-assign whichever fitter ISN'T the sibling's.
      // Prefer Thompson, then Steve, then Luke — skipping the sibling's fitter
      // and anyone away on holiday while the pair of installs runs.
      const preferredOrder = ["Thompson", "Steve", "Luke"].filter(f => f !== sibling.installer);
      const sibEnd = addDays(sibling.start, Math.max(1, Math.ceil(installDays)));
      installer = preferredOrder.find(f => !fitterOnHolidayDuring(f, sibling.start, sibEnd, settings.fitterHolidays)) || preferredOrder[0];
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "sibling",
        message: `Parallel install with ${sibling.jobName} — assigned to ${installer}`,
      });
    } else if (installer === sibling.installer) {
      // User picked the same fitter as the sibling — flag the conflict, don't change anything
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "installer_conflict",
        message: `${installer} can't fit both ${sibling.jobName} and this job at the same time — change one of them`,
      });
    } else {
      // User picked a different fitter to the sibling — perfect
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "sibling",
        message: `Parallel install with ${sibling.jobName} — you're using ${installer}`,
      });
    }
  } else {
    // No sibling: need to pick a primary fitter
    if (isAuto) {
      // Find the fitter who's free earliest from earliestInstallStart,
      // preferring Steve, then Thompson, then Luke.
      const candidates = FITTERS;
      let best = null;
      for (const f of candidates) {
        const earliestForThis = findEarliestInstallSlot(
          f, earliestInstallStart, Math.ceil(installDays), state, holidays, settings.fitterHolidays
        );
        if (!best || earliestForThis < best.date ||
            (earliestForThis.getTime() === best.date.getTime() &&
             FITTER_CONFIG[f].order < FITTER_CONFIG[best.fitter].order)) {
          best = { fitter: f, date: earliestForThis };
        }
      }
      installer = best.fitter;
      // A manually placed install date is never pushed later to wait for a
      // free fitter — that made a dragged install land somewhere other than
      // where it was dropped whenever both fitters were busy. The overlap
      // check below just warns about the clash instead.
      if (!job.installOverride) proposedStart = best.date;
    }
  }

  // Date/fitter double-booking is allowed board-wide — the workshop may
  // deliberately overschedule, and the scheduler shouldn't silently reshuffle
  // jobs to avoid it. We only ever auto-move for genuine fitter unavailability
  // (holiday), and only for jobs the user hasn't manually drag-positioned.
  const skipAutoMove = !!job.installOverride;

  if (isTeam) {
    // Team install: check ALL fitters for collisions and holidays at this date.
    // Don't auto-move — just warn so the user can decide.
    const proposedSeq = workingDaysSeq(proposedStart, Math.ceil(installDays), holidays);
    const propEnd = addDays(proposedSeq[proposedSeq.length - 1], 1);
    for (const f of FITTERS) {
      // Collision with another booking?
      const fSched = state.installerSchedules[f] || [];
      for (const booked of fSched) {
        if (proposedSeq[0] < booked.end && propEnd > booked.start) {
          warnings.push({
            jobId: job.id,
            jobName: job.name,
            type: "installer_conflict",
            message: `Team install conflicts with ${f}'s booking on ${fmtUK(booked.start)} (${booked.jobName})`,
          });
        }
      }
      // Holiday clash?
      const onHol = fitterOnHolidayDuring(f, proposedSeq[0], propEnd, settings.fitterHolidays);
      if (onHol && !String(onHol.id).startsWith("start_")) {
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "installer_conflict",
          message: `Team install: ${f} on holiday ${fmtUK(onHol.start)}–${fmtUK(onHol.end)}`,
        });
      }
    }
  } else {
  // Normal (non-team) collision check — flag a clash with this fitter's
  // existing bookings, but never move anything because of it. Overlapping
  // installs are the workshop's call, not something the scheduler resolves.
  const sched = state.installerSchedules[installer] || [];
  {
    const proposedSeq = workingDaysSeq(proposedStart, Math.ceil(installDays), holidays);
    const propEnd = addDays(proposedSeq[proposedSeq.length - 1], 1);
    for (const booked of sched) {
      if (proposedSeq[0] < booked.end && propEnd > booked.start) {
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "installer_conflict",
          message: `${installer} already booked ${fmtUK(booked.start)}–${fmtUK(addDays(booked.end, -1))} for ${booked.jobName} — overlaps this install`,
        });
        break;
      }
    }
  }
  // Holiday check (after fitter chosen): if assigned fitter is on holiday,
  // auto-reassign to an available alternative — UNLESS the job is locked
  // or has been manually drag-positioned, in which case we warn but don't move.
  if (!skipAutoMove) {
  {
    const proposedSeq = workingDaysSeq(proposedStart, Math.ceil(installDays), holidays);
    const propEnd = addDays(proposedSeq[proposedSeq.length - 1], 1);
    const onHol = fitterOnHolidayDuring(installer, proposedSeq[0], propEnd, settings.fitterHolidays);
    if (onHol) {
      const oldInstaller = installer;
      if (job.locked) {
        // Job is locked — don't move anything, just warn loudly
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "installer_conflict",
          message: `LOCKED job: ${oldInstaller} now on holiday ${fmtUK(onHol.start)}–${fmtUK(onHol.end)} — needs manual review`,
        });
      } else if (!isAuto) {
        // User picked this fitter explicitly — respect their choice, just warn
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "installer_conflict",
          message: `${oldInstaller} on holiday ${fmtUK(onHol.start)}–${fmtUK(onHol.end)} but you've assigned them — change fitter or move date`,
        });
      } else {
        // Auto-assigned: try to find an alternative quietly
        const alternatives = FITTERS.filter(f => f !== oldInstaller);
        let reassigned = null;
        for (const altF of alternatives) {
          const altSlot = findEarliestInstallSlot(
            altF, proposedStart, Math.ceil(installDays), state, holidays, settings.fitterHolidays
          );
          const altSeq = workingDaysSeq(altSlot, Math.ceil(installDays), holidays);
          const altEnd = addDays(altSeq[altSeq.length - 1], 1);
          if (!fitterOnHolidayDuring(altF, altSeq[0], altEnd, settings.fitterHolidays)) {
            reassigned = { fitter: altF, date: altSlot };
            break;
          }
        }
        if (reassigned) {
          installer = reassigned.fitter;
          proposedStart = reassigned.date;
          warnings.push({
            jobId: job.id,
            jobName: job.name,
            type: "installer",
            message: `${oldInstaller} on holiday ${fmtUK(onHol.start)}–${fmtUK(onHol.end)} — reassigned to ${installer}`,
          });
        } else {
          warnings.push({
            jobId: job.id,
            jobName: job.name,
            type: "installer_conflict",
            message: `${oldInstaller} on holiday and no alternative available — install needs manual review`,
          });
        }
      }
    }
  }
  } // end if (!skipAutoMove) for holiday check
  } // end else (non-team) wrapper

  // For siblings, recompute install duration based on combined cabinet count.
  // Manual override on this job (if set) wins over the formula.
  if (sibling) {
    const combinedCabs = (sibling.combinedCabs || sibling.cabCount) + jobCabCount;
    installDays = (job.installDaysOverride && job.installDaysOverride > 0)
      ? job.installDaysOverride
      : installDaysForCabinets(combinedCabs);
    sibling.combinedCabs = combinedCabs;
    sibling.combinedInstallDays = installDays;
  }

  if (!sibling && proposedStart > earliestInstallStart) {
    warnings.push({
      jobId: job.id,
      jobName: job.name,
      type: "installer",
      message: `${installer} unavailable on earliest install date — pushed to ${fmtUK(proposedStart)}`,
    });
  }

  // Resolve secondary fitter (an optional second fitter on the same install).
  // Only applies to non-team, non-sibling jobs. Must be a real fitter and
  // different from the primary.
  let secondaryInstaller = "";
  const installAlreadyHappened = dayKey(earliestInstallStart) < dayKey(new Date());
  if (job.secondaryInstaller === "Chris" && installAlreadyHappened) {
    // Already installed historically — leave the record as-is, it's fact.
    secondaryInstaller = "Chris";
  } else if (job.secondaryInstaller === "Chris") {
    // Chris no longer installs — job data may still list him from before.
    // Just drop him rather than crash, but flag it so it's not silent.
    warnings.push({
      jobId: job.id,
      jobName: job.name,
      type: "installer",
      message: `Chris no longer installs — dropped as secondary fitter, please review`,
    });
  }
  if (!isTeam && !sibling && job.secondaryInstaller && FITTERS.includes(job.secondaryInstaller)
      && job.secondaryInstaller !== installer) {
    secondaryInstaller = job.secondaryInstaller;
    // Check the secondary fitter's availability and warn if there's a clash
    const proposedSeq = workingDaysSeq(proposedStart, Math.ceil(installDays), holidays);
    const propEnd = addDays(proposedSeq[proposedSeq.length - 1], 1);
    const secSched = state.installerSchedules[secondaryInstaller] || [];
    for (const booked of secSched) {
      if (proposedSeq[0] < booked.end && propEnd > booked.start) {
        warnings.push({
          jobId: job.id,
          jobName: job.name,
          type: "installer_conflict",
          message: `Secondary fitter ${secondaryInstaller} already booked on ${fmtUK(booked.start)} for ${booked.jobName} — needs review`,
        });
        break;
      }
    }
    // Holiday check for secondary
    const secOnHol = fitterOnHolidayDuring(secondaryInstaller, proposedSeq[0], propEnd, settings.fitterHolidays);
    if (secOnHol) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "installer_conflict",
        message: `Secondary fitter ${secondaryInstaller} on holiday ${fmtUK(secOnHol.start)}–${fmtUK(secOnHol.end)}`,
      });
    }
  }

  const installSeq = workingDaysSeq(proposedStart, Math.ceil(installDays), holidays);
  const installEnd = addDays(installSeq[installSeq.length - 1], 1);
  // Resolve actual delivery date: user-set if provided (snapped to working day), else day 1 of install
  let deliveryDate;
  if (job.deliveryDate) {
    const parsed = parseISO(job.deliveryDate);
    deliveryDate = (isWeekend(parsed) || holidays.has(dayKey(parsed)))
      ? nextWorkingDay(parsed, holidays)
      : parsed;
  } else {
    deliveryDate = installSeq[0];
  }
  tasks.push({
    stage: "install",
    start: installSeq[0],
    end: installEnd,
    days: installDays,
    installer,
    secondaryInstaller: secondaryInstaller || null,
    siblingOf: sibling ? sibling.jobName : null,
    deliveryDate,
    isOverridden: !!(job.installOverride || (job.installDaysOverride && job.installDaysOverride > 0)),
  });

  // Buffer check: count working days between reassembly end and install start.
  // Only the "below minimum" case is worth surfacing now — the softer
  // "below ideal, tight squeeze" warning was firing on nearly every job and
  // added no decision-useful signal, so it's gone. This only touches the
  // warning; workshopBufferIdeal itself still governs actual install
  // placement elsewhere (line ~1820), untouched.
  {
    let bufferActual = 0;
    let cur = new Date(reassemblyEndDate.getTime());
    cur = nextWorkingDay(cur, holidays);
    while (cur < installSeq[0]) {
      bufferActual++;
      cur = addDays(cur, 1);
      cur = nextWorkingDay(cur, holidays);
    }
    if (bufferActual < workshopBufferMin) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "buffer_too_tight",
        message: `Workshop buffer below minimum (${bufferActual}d vs ${workshopBufferMin}d min). Job needs review.`,
      });
    }
  }

  // Final Survey Reminder — 25 working days (5 working weeks) before install
  let surveyDay = installSeq[0];
  let back = 25;
  while (back > 0) {
    surveyDay = addDays(surveyDay, -1);
    if (!isWeekend(surveyDay) && !holidays.has(dayKey(surveyDay))) back--;
  }
  tasks.push({
    stage: "final_survey",
    start: surveyDay,
    end: addDays(surveyDay, 1),
    days: 1,
  });

  // Record van bookings (deliveries). Jobs >25 cabs = 2 deliveries over 2 working days.
  const vanBookings = [];
  const numDeliveries = deliveriesForJob(jobCabCount);
  // Delivery starts on the user-set deliveryDate if provided, otherwise day 1 of install
  let vanDay;
  if (job.deliveryDate) {
    const parsed = parseISO(job.deliveryDate);
    // Snap to working day if user picked a weekend/holiday
    if (isWeekend(parsed) || holidays.has(dayKey(parsed))) {
      vanDay = nextWorkingDay(parsed, holidays);
    } else {
      vanDay = parsed;
    }
  } else {
    vanDay = installSeq[0];
  }
  for (let d = 0; d < numDeliveries; d++) {
    vanBookings.push({
      date: new Date(vanDay.getTime()),
      jobName: job.name,
      customer,
      isSibling: !!sibling,
    });
    vanDay = addDays(vanDay, 1);
    vanDay = nextWorkingDay(vanDay, holidays);
  }

  // Worktop template - default 7 working days after install starts (+ template extra from features)
  let templateDay = installSeq[0];
  const templateGap = (settings.templateDaysAfterInstall ?? 7) + (impact.templateExtra || 0);
  for (let i = 0; i < templateGap; i++) {
    templateDay = addDays(templateDay, 1);
    templateDay = nextWorkingDay(templateDay, holidays);
  }
  tasks.push({
    stage: "template",
    start: templateDay,
    end: addDays(templateDay, 1),
    days: 1,
  });

  // Worktop install - default 7 working days after template
  let worktopInstallDay = templateDay;
  const worktopGap = settings.worktopInstallDaysAfterTemplate ?? 7;
  for (let i = 0; i < worktopGap; i++) {
    worktopInstallDay = addDays(worktopInstallDay, 1);
    worktopInstallDay = nextWorkingDay(worktopInstallDay, holidays);
  }
  tasks.push({
    stage: "worktop_install",
    start: worktopInstallDay,
    end: addDays(worktopInstallDay, 1),
    days: 1,
  });

  // Check if install slipped PAST the target week (not just the target day).
  // Same-week stagger (Mon → Wed) is fine — only flag week-level overflow.
  if (job.targetInstallWeek) {
    const targetMon = mondayOfWeek(job.targetInstallWeek, holidays);
    const targetWk = getWeekKey(targetMon);
    const actualWk = getWeekKey(installSeq[0]);
    if (actualWk > targetWk) {
      warnings.push({
        jobId: job.id,
        jobName: job.name,
        type: "slip",
        message: `Install slipped past target week (target: w/c ${fmtUK(targetMon)}, actual: w/c ${fmtUK(mondayOfWeek(dayKey(installSeq[0]), holidays))})`,
      });
    }
  }

  return {
    tasks,
    benchDays,
    finishDays,
    // Only the CNC-cutting portion is a shared resource other jobs' cutting
    // needs to avoid — null when this job has no separate cutting day at all
    // (a small job that's entirely a single prep day).
    machiningInterval: (cncDays > 0 && cncStart) ? { start: cncStart, end: cncEnd } : null,
    machiningWasPinned,
    benchInterval,
    benchWasPinned,
    finishingInterval,
    finishWasPinned,
    installer,
    secondaryInstaller,
    installerBooking: { start: installSeq[0], end: installEnd, jobName: job.name },
    installBooking: {
      customer,
      jobName: job.name,
      start: installSeq[0],
      end: installEnd,
      installer,
      cabCount: jobCabCount,
      weekKey: getWeekKey(installSeq[0]),
      isSibling: !!sibling,
    },
    vanBookings,
    warnings,
    finishingPushed,
    installStart: installSeq[0],
    installEnd,
  };
}

// ============================================================
// WHAT-IF SLOT FINDER
// ============================================================
// Given a hypothetical job and a list of existing scheduled jobs, find:
//  1. The earliest possible install date (best case)
//  2. The earliest install date that doesn't cause finishing bunching
//  3. The earliest install date that hits a target window without compromise
// Returns multiple options so the user can pick.
// ============================================================

function findBestSlot(hypoJob, existingJobs, holidays, settings, options = {}) {
  settings = { ...settings, fitterHolidays: withFitterStarts(settings.fitterHolidays) };
  // First, build the current state by scheduling all existing jobs
  const { scheduled } = scheduleJobs(existingJobs, holidays, settings);

  // Build state snapshot from scheduled jobs
  const state = {
    machiningOccupied: [],
    benchOccupied: [],
    finishingOccupied: [],
    installerSchedules: {},
    installBookings: [],
    vanBookings: [],
  };
  FITTERS.forEach(f => state.installerSchedules[f] = []);

  for (const job of scheduled) {
    if (!job.tasks?.length) continue;
    const machTask = job.tasks.find(t => t.stage === "machining");
    const benchTask = job.tasks.find(t => t.stage === "bench");
    const finishTask = job.tasks.find(t => t.stage === "finishing");
    const installTask = job.tasks.find(t => t.stage === "install");
    if (machTask && machTask.cncDays > 0 && machTask.cncStart) {
      // Only the CNC-cutting portion is shared line time — the prep day is
      // separate work (see scheduleSingleJob) and doesn't block the line.
      const cncSeq = workingDaysSeq(machTask.cncStart, machTask.cncDays, holidays);
      const cncEnd = addDays(cncSeq[cncSeq.length - 1], 1);
      state.machiningOccupied.push({ start: machTask.cncStart, end: cncEnd, jobName: job.name, jobId: job.id });
    }
    if (benchTask?.startSlot && benchTask?.endSlot) {
      state.benchOccupied.push({ startSlot: benchTask.startSlot, endSlot: benchTask.endSlot, jobName: job.name, jobId: job.id });
    }
    if (finishTask?.startSlot && finishTask?.endSlot) {
      state.finishingOccupied.push({ startSlot: finishTask.startSlot, endSlot: finishTask.endSlot, jobName: job.name, jobId: job.id });
    }
    if (installTask && installTask.installer) {
      // Team installs claim all three fitters, same as the live scheduling
      // loop in scheduleJobs — installerSchedules has no "Team" key of its
      // own, so indexing it directly would throw.
      if (installTask.installer === "Team") {
        FITTERS.forEach(f => {
          state.installerSchedules[f].push({
            start: installTask.start,
            end: installTask.end,
            jobName: job.name + " (team)",
          });
        });
      } else if (state.installerSchedules[installTask.installer]) {
        state.installerSchedules[installTask.installer].push({
          start: installTask.start,
          end: installTask.end,
          jobName: job.name,
        });
      }
      state.installBookings.push({
        customer: customerFromJobName(job.name),
        jobName: job.name,
        start: installTask.start,
        end: installTask.end,
        installer: installTask.installer,
        cabCount: totalCabinets(job),
        weekKey: getWeekKey(installTask.start),
      });
      // Reconstruct van bookings from install task
      const jobCabs = totalCabinets(job);
      const numDels = deliveriesForJob(jobCabs);
      let vd = installTask.start;
      for (let d = 0; d < numDels; d++) {
        state.vanBookings.push({
          date: new Date(vd.getTime()),
          jobName: job.name,
          customer: customerFromJobName(job.name),
          isSibling: !!installTask.siblingOf,
        });
        vd = addDays(vd, 1);
        vd = nextWorkingDay(vd, holidays);
      }
    }
  }

  // Try a few placement strategies and return the best ones
  const impact = featureImpact(hypoJob.features);

  // Option A: Auto-assigned (scheduler picks best fitter) — this is the headline
  const optionA = scheduleSingleJob(
    { ...hypoJob, installer: "auto" },
    deepCloneState(state), holidays, settings, impact
  );

  // Option B: Try each fitter individually.
  const fitterOptions = FITTERS.map(fitter => {
    const job = { ...hypoJob, installer: fitter };
    const result = scheduleSingleJob(job, deepCloneState(state), holidays, settings, impact);
    return {
      fitter,
      isSupport: FITTER_CONFIG[fitter].role === "support",
      ...result,
    };
  });
  // Best fitter for main display - prefer auto result
  const bestFitter = {
    fitter: optionA.installer,
    ...optionA,
  };

  // Option C: If user gave a target install date, see if any fitter can hit it
  let targetOption = null;
  if (hypoJob.targetInstallWeek) {
    const target = parseISO(hypoJob.targetInstallWeek);
    const eligible = fitterOptions.filter(o => !o.isSupport);
    const hits = eligible.filter(o =>
      workingDaysBetween(target, o.installStart, holidays) <= 0
    );
    if (hits.length) {
      targetOption = hits.reduce((a, b) =>
        a.installStart <= b.installStart ? a : b
      );
    }
  }

  return {
    earliest: optionA,
    bestFitter,
    fitterOptions,
    targetOption,
    state,
  };
}

function cloneSlot(slot) {
  return { date: new Date(slot.date.getTime()), used: slot.used };
}

function cloneOccupied(occupied) {
  return occupied.map(b => ({
    startSlot: cloneSlot(b.startSlot),
    endSlot: cloneSlot(b.endSlot),
    jobName: b.jobName,
    jobId: b.jobId,
  }));
}

// Whole-day analog of cloneOccupied, for the machining line's plain
// {start, end} Date shape (no fractional slot).
function cloneMachiningOccupied(occupied) {
  return occupied.map(b => ({
    start: new Date(b.start.getTime()),
    end: new Date(b.end.getTime()),
    jobName: b.jobName,
    jobId: b.jobId,
  }));
}

function deepCloneState(state) {
  return {
    machiningOccupied: cloneMachiningOccupied(state.machiningOccupied),
    benchOccupied: cloneOccupied(state.benchOccupied),
    finishingOccupied: cloneOccupied(state.finishingOccupied),
    installerSchedules: Object.fromEntries(
      Object.entries(state.installerSchedules).map(([k, v]) => [
        k,
        v.map(b => ({ start: new Date(b.start.getTime()), end: new Date(b.end.getTime()), jobName: b.jobName })),
      ])
    ),
    installBookings: (state.installBookings || []).map(b => ({
      ...b,
      start: new Date(b.start.getTime()),
      end: new Date(b.end.getTime()),
    })),
    vanBookings: (state.vanBookings || []).map(b => ({
      ...b,
      date: new Date(b.date.getTime()),
    })),
  };
}

// ============================================================
// MULTI-DEVICE SYNC MERGE
// ============================================================

// Reconciles this device's local job list against whatever the server
// currently has before a save (or after a realtime notification) blindly
// overwrites one with the other. Without this, two devices open at once —
// e.g. a workshop tablet and someone's laptop — can silently clobber each
// other: each periodically saves its ENTIRE job list, so device B saving
// its own (older) copy a moment after device A drags a bar wipes out A's
// change, which then "snaps back" once A's own sync notices B's write.
//
// `base` is the last job list this device knows was in sync with the
// server (see lastSyncedJobsRef); `mine` is this device's current local
// jobs; `theirs` is what was just read from the server. Every job update
// in this codebase replaces the object (`{...j, ...patch}` / `.map(...)`),
// never mutates in place, so an UNCHANGED job keeps the exact same object
// reference across renders — comparing `mine`'s entries against `base` by
// reference is enough to tell exactly which jobs this device actually
// touched, with no deep-equality needed. Anything touched locally wins;
// anything untouched takes whatever the server has (picking up remote
// edits, or a remote delete).
function mergeJobs(base, mine, theirs) {
  const baseById = new Map((base || []).map(j => [j.id, j]));
  const theirsById = new Map((theirs || []).map(j => [j.id, j]));
  const merged = [];
  const handled = new Set();
  for (const m of (mine || [])) {
    handled.add(m.id);
    const touchedLocally = baseById.get(m.id) !== m; // new (no base entry) or edited (different ref)
    if (touchedLocally) {
      merged.push(m);
    } else {
      const t = theirsById.get(m.id);
      if (t !== undefined) {
        // Untouched locally — take the server's copy, but keep OUR reference
        // if the content is actually identical. theirs is always a fresh
        // JSON.parse, so a plain `merged.push(t)` here made every reload
        // produce a brand-new array of new object references even when
        // nothing had changed, which broke sameJobs's reference check below
        // (it always saw "different"), which called setJobs on every single
        // reload, which re-triggered the jobs-save effect and re-broadcast —
        // an echo loop exactly like the settings/reminders/warnings one,
        // just in the one place that was believed to already be protected.
        // Confirmed live 2026-09-24: with the settings/reminders/warnings
        // fixes shipped, a 2+ tab echo loop was still running; it stopped
        // the moment this line started preserving the local reference.
        merged.push(JSON.stringify(m) === JSON.stringify(t) ? m : t);
      }
      // else: untouched locally, server no longer has it — respect the remote delete
    }
  }
  for (const t of (theirs || [])) {
    if (handled.has(t.id) || baseById.has(t.id)) continue;
    merged.push(t); // a job added on another device we've never seen
  }
  return merged;
}

// Cheap post-merge check: did merging in the server's copy actually change
// anything this device is displaying? Reference-equal, order-preserving in
// the common (no-conflict) case by construction of mergeJobs above, so this
// avoids an unnecessary setJobs (and the save-effect re-run it would cause)
// when the merge found nothing new to pick up.
function sameJobs(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ============================================================
// UI COMPONENTS
// ============================================================

function App() {
  const [jobs, setJobs] = useState([]);
  const [settings, setSettings] = useState({
    startDate: fmtISO(new Date()),
    installDays: 5,
    dispatchGapDays: 1,
    templateDaysAfterInstall: 7,
    worktopInstallDaysAfterTemplate: 7,
    workshopBufferIdealDays: 3,    // ideal days between reassembly end and install
    workshopBufferMinDays: 1,      // never go below this
    holidays: [], // array of ISO dates (workshop closures - all fitters/workshop)
    fitterHolidays: [], // array of { id, fitter, start, end, note? }
    lastUpdateDate: "", // ISO date of last weekly real-world check-in
    lastVarianceReviewDate: "", // ISO date the floor-board variance was last reviewed/accepted
  });
  const [floorActuals, setFloorActuals] = useState({}); // { "YYYY-MM-DD": {stage: {jobId: count}, offPlan: [...]} }
  const [showVarianceReview, setShowVarianceReview] = useState(false);
  const [editingJobId, setEditingJobId] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showWhatIf, setShowWhatIf] = useState(false);
  const [showRateReview, setShowRateReview] = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  const [dismissedReminders, setDismissedReminders] = useState({}); // { "jobId:surveyDate": true }
  const [showWeeklyUpdate, setShowWeeklyUpdate] = useState(false);
  const [updatePromptText, setUpdatePromptText] = useState("");
  const [updateFeedback, setUpdateFeedback] = useState(null); // { ok, message, updates, unparsed, offset }
  const [loading, setLoading] = useState(true);

  // Drag-freeze: when a Gantt bar is dragged/resized/reset, every OTHER job's
  // bench/finishing position gets temporarily pinned to wherever it's
  // CURRENTLY rendered — session-only, never saved to storage — so the one
  // job you're actually touching can move without the shared bench/finishing
  // capacity search reflowing the whole rest of the year along with it. Any
  // other kind of edit (form field, add/delete job, settings, import,
  // undo/redo) clears it, so normal auto-flow resumes for real changes.
  // { jobId: { benchOverride?, benchDaysOverride?, benchOverrideUsed?,
  //            finishingOverride?, finishingDaysOverride?, finishingOverrideUsed? } }
  const [dragFreeze, setDragFreeze] = useState(null);

  // Undo/redo history — a stack of { jobs, settings } snapshots. jobs/settings
  // are always replaced (never mutated) elsewhere in this component, so
  // storing the reference is enough; no cloning needed.
  const [historyStack, setHistoryStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const MAX_HISTORY = 20;
  const lastCommittedRef = useRef(null);
  const historyInitRef = useRef(false);
  // Set by undo()/redo() right before they call setJobs/setSettings, so the
  // capture effect below (which runs again on that resulting render) treats
  // it as an already-settled point rather than racing its own debounce timer
  // against the state undo/redo just restored.
  const isUndoRedoActionRef = useRef(false);

  // Track the timestamp of our last write so we can ignore realtime echoes
  // of our own changes (the Supabase realtime fires when WE save, which
  // would otherwise trigger a reload and overwrite local state).
  const lastWriteAtRef = useRef(0);

  // Always-current mirror of `jobs`, for code (the debounced save effect,
  // reloadFromStorage) that needs the latest local state but can't rely on
  // its own closure being fresh — see mergeJobs above.
  const jobsRef = useRef(jobs);
  useEffect(() => { jobsRef.current = jobs; }, [jobs]);
  // The last job list this device knows matched the server — the merge
  // base for reconciling local edits against whatever another device may
  // have written since. Updated after every successful load, save, and
  // merge-reload.
  const lastSyncedJobsRef = useRef(null);
  // Same "always current" mirror as jobsRef, for settings — settings has no
  // per-item merge concern (unlike jobs, it's one shared object, not a
  // list), so a plain equality check before setSettings is enough; it just
  // never got one. Without it, reloadFromStorage always created a new
  // settings object even when nothing changed, which re-triggered the
  // debounced settings-save effect below, which re-broadcast, which
  // triggered every OTHER connected client's reload the same way — a
  // permanent ping-pong between any 2+ connected clients (any scheduler
  // tab + the always-on floor board TV counts). Confirmed live 2026-09-24:
  // two tabs open, zero real edits, and the realtime callback fired 15
  // times within a second and kept climbing — the real driver of a
  // Supabase egress-quota breach that day, once `jobs` was already fixed
  // by mergeJobs but `settings` was missed.
  const settingsRef = useRef(settings);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  // Same guard, same reason, for dismissedReminders — it had the identical
  // unconditional-setState bug and kept the echo loop alive live in
  // production even after the settings fix above shipped (confirmed
  // 2026-09-24: two tabs, zero edits, still climbing post-fix).
  const dismissedRemindersRef = useRef(dismissedReminders);
  useEffect(() => { dismissedRemindersRef.current = dismissedReminders; }, [dismissedReminders]);

  // Load from storage (reusable function for realtime sync)
  const reloadFromStorage = async () => {
    try {
      const j = await window.storage.get("ew-jobs");
      if (j?.value) {
        const serverJobs = JSON.parse(j.value);
        const merged = mergeJobs(lastSyncedJobsRef.current, jobsRef.current, serverJobs);
        lastSyncedJobsRef.current = merged;
        setDragFreeze(null);
        if (!sameJobs(merged, jobsRef.current)) setJobs(merged);
      }
    } catch {}
    try {
      const s = await window.storage.get("ew-settings");
      if (s?.value) {
        const incoming = JSON.parse(s.value);
        if (JSON.stringify(incoming) !== JSON.stringify(settingsRef.current)) setSettings(incoming);
      }
    } catch {}
    try {
      const r = await window.storage.get("ew-dismissed-reminders");
      if (r?.value) {
        const incoming = JSON.parse(r.value);
        if (JSON.stringify(incoming) !== JSON.stringify(dismissedRemindersRef.current)) setDismissedReminders(incoming);
      }
    } catch {}
    if (!IS_BOARD) await loadFloorActuals();   // the board never reads these
  };

  // Pull every floor:YYYY-MM-DD record (the floor board's daily tap counts) —
  // matching the exact daily-record shape excludes both floor:wtd: (week-to-
  // date) and floor:drawers (the batch list) — an earlier, looser "starts
  // with floor: and isn't wtd:" filter let floor:drawers's key sort after
  // every real date string, which broke the variance review's "latest date"
  // detection the moment any drawer batch existed.
  const loadFloorActuals = async () => {
    try {
      const [oldListing, newListing] = await Promise.all([window.storage.list("floor:"), window.storage.list("floor2:")]);
      const listing = { keys: [...(oldListing?.keys || []), ...(newListing?.keys || [])] };
      const dayKeyRe = /^floor2?:\d{4}-\d{2}-\d{2}$/;
      const dayKeys = (listing?.keys || []).filter(k => dayKeyRe.test(k));
      const entries = {};
      for (const k of dayKeys) {
        try {
          const r = await window.storage.get(k);
          // Old-named keys come first in the list and floor2: keys last, so
          // for any date both exist the newer record wins.
          if (r?.value) entries[k.replace(/^floor2?:/, "")] = JSON.parse(r.value);
        } catch {}
      }
      setFloorActuals(entries);
    } catch {}
  };

  // Wrap window.storage.set so it always records lastWriteAt (used by realtime
  // echo suppression below). Returns a promise that resolves when the save completes.
  const safeSet = (key, value) => {
    lastWriteAtRef.current = Date.now();
    return window.storage.set(key, value).catch(console.error);
  };

  useEffect(() => {
    (async () => { await reloadFromStorage(); setLoading(false); })();
  }, []);

  // Realtime sync — when ANOTHER device changes data, reload.
  // Suppress reloads if a realtime notification arrives within 3 seconds of
  // OUR own save (those are echoes, not real remote changes).
  useEffect(() => {
    if (loading) return;
    if (!window.storage.subscribe) return;
    let debounceTimer = null;
    let floorTimer = null;
    const unsubscribe = window.storage.subscribe((payload) => {
      // A floor board tap (floor:* key) changes nothing in jobs/settings, so
      // it must not trigger the full reload (ew-jobs plus every historic
      // floor record) — that ran on every tap on every open screen. The
      // floor board itself ignores it here; the main scheduler just
      // refreshes its floor actuals now and then.
      const key = payload && payload.key;
      if (key && /^floor2?:/.test(key)) {
        if (IS_BOARD) return;
        clearTimeout(floorTimer);
        floorTimer = setTimeout(() => { loadFloorActuals(); }, 10000);
        return;
      }
      // Ignore notifications that arrive shortly after our own save —
      // they're just realtime echoes of changes we ourselves made.
      const sinceLastWrite = Date.now() - lastWriteAtRef.current;
      if (sinceLastWrite < 3000) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => { reloadFromStorage(); }, 800);
    });
    return () => { clearTimeout(debounceTimer); clearTimeout(floorTimer); unsubscribe(); };
  }, [loading]);

  // Undo history capture — DEBOUNCED (1s of no further change) so a burst of
  // edits (typing a field, dragging a bar) collapses into one undo step
  // rather than one per keystroke. The first run after load establishes the
  // baseline without recording a step. Known limitation: a remote change
  // from another device also produces an undo step — acceptable for a
  // single-workshop tool rather than building multi-device-aware history.
  useEffect(() => {
    if (loading || IS_READONLY || IS_BOARD) return;
    if (!historyInitRef.current) {
      lastCommittedRef.current = { jobs, settings };
      historyInitRef.current = true;
      return;
    }
    if (isUndoRedoActionRef.current) {
      // This render is undo()/redo() restoring a snapshot, not a new user
      // edit — treat it as already-settled instead of debouncing/capturing.
      // Don't reset the ref here: the save-jobs effect below also needs to
      // see it as true during this same commit (see undo()/redo(), which
      // schedule the reset for right after this tick instead).
      lastCommittedRef.current = { jobs, settings };
      return;
    }
    const timer = setTimeout(() => {
      const prev = lastCommittedRef.current;
      if (prev && (prev.jobs !== jobs || prev.settings !== settings)) {
        setHistoryStack(h => [...h.slice(-(MAX_HISTORY - 1)), prev]);
        setRedoStack([]);
        lastCommittedRef.current = { jobs, settings };
      }
    }, 1000);
    return () => clearTimeout(timer);
  }, [jobs, settings, loading]);

  // Undo/redo set isUndoRedoActionRef synchronously so every effect reacting
  // to this same jobs/settings change (history capture above, the save-jobs
  // empty-array guard below) can see it during this commit, then clear it
  // shortly after — asynchronously, so it's still true when those effects'
  // bodies run (effects run synchronously within the commit; a plain
  // "reset it in the first effect that reads it" would hide it from the
  // others, since effects for one commit run in declaration order).
  const undo = () => {
    if (historyStack.length === 0) return;
    const prev = historyStack[historyStack.length - 1];
    setRedoStack(r => [...r, { jobs, settings }]);
    setHistoryStack(h => h.slice(0, -1));
    isUndoRedoActionRef.current = true;
    setDragFreeze(null);
    setJobs(prev.jobs);
    setSettings(prev.settings);
    setTimeout(() => { isUndoRedoActionRef.current = false; }, 0);
  };
  const redo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setHistoryStack(h => [...h, { jobs, settings }]);
    setRedoStack(r => r.slice(0, -1));
    isUndoRedoActionRef.current = true;
    setDragFreeze(null);
    setJobs(next.jobs);
    setSettings(next.settings);
    setTimeout(() => { isUndoRedoActionRef.current = false; }, 0);
  };

  // Save jobs — DEBOUNCED so rapid typing/dragging doesn't fire 20 saves.
  // Waits 600ms after the last change before writing. Includes the
  // empty-array safety guard so a transient empty state can't wipe data —
  // except when undo/redo deliberately restored an empty array, which is a
  // real historical state to persist, not a race to guard against.
  //
  // Before writing, merges against whatever's currently on the server (see
  // mergeJobs) instead of blindly overwriting it — otherwise this device's
  // periodic whole-list save can silently erase an edit another device made
  // in the meantime (see project_multi_device_sync_merge).
  const wasUndoRedoForSave = isUndoRedoActionRef.current;
  useEffect(() => {
    if (loading || IS_READONLY || IS_BOARD) return;
    const t = setTimeout(async () => {
      if (jobs.length === 0 && !wasUndoRedoForSave) {
        // Safety check: don't overwrite non-empty Supabase data with an empty array
        window.storage.get("ew-jobs").then(r => {
          if (!r || !r.value) {
            safeSet("ew-jobs", JSON.stringify(jobs));
            return;
          }
          try {
            const existing = JSON.parse(r.value);
            if (Array.isArray(existing) && existing.length === 0) return;
            console.warn("Refusing to save empty jobs array over existing data. Reloading from Supabase.");
            setDragFreeze(null);
            setJobs(existing);
          } catch (e) {
            console.error("Failed to parse existing jobs:", e);
          }
        }).catch(console.error);
        return;
      }
      let toSave = jobs;
      try {
        const server = await window.storage.get("ew-jobs");
        if (server?.value) {
          const serverJobs = JSON.parse(server.value);
          const merged = mergeJobs(lastSyncedJobsRef.current, jobs, serverJobs);
          toSave = merged;
          if (!sameJobs(merged, jobs)) setJobs(merged);
        }
      } catch (e) { console.error(e); }
      lastSyncedJobsRef.current = toSave;
      safeSet("ew-jobs", JSON.stringify(toSave));
    }, 600);
    return () => clearTimeout(t);
  }, [jobs, loading]);

  // Save settings (debounced too — same reasoning)
  useEffect(() => {
    if (loading || IS_READONLY || IS_BOARD) return;
    const t = setTimeout(() => safeSet("ew-settings", JSON.stringify(settings)), 600);
    return () => clearTimeout(t);
  }, [settings, loading]);

  useEffect(() => {
    if (loading || IS_READONLY || IS_BOARD) return;
    const t = setTimeout(() => safeSet("ew-dismissed-reminders", JSON.stringify(dismissedReminders)), 600);
    return () => clearTimeout(t);
  }, [dismissedReminders, loading]);

  const holidaySet = useMemo(() => {
    const set = new Set(UK_BANK_HOLIDAYS);
    (settings.holidays || []).forEach(h => set.add(h));
    return set;
  }, [settings.holidays]);

  const { scheduled, warnings, dayLayout } = useMemo(() => {
    // Apply the drag-freeze as synthetic, unsaved overrides for this
    // computation only — jobs itself (what gets persisted) is untouched.
    const jobsForCompute = dragFreeze
      ? jobs.map(j => dragFreeze[j.id] ? { ...j, ...dragFreeze[j.id] } : j)
      : jobs;
    return scheduleJobs(jobsForCompute, holidaySet, settings);
  }, [jobs, holidaySet, settings, dragFreeze]);

  // Build warning fingerprints. A warning's identity = type + job + message,
  // so when the schedule shifts and produces a different message for the same
  // job, the warning re-fires automatically (different fingerprint).
  const fingerprintFor = (w) => `${w.type}|${w.jobName || ""}|${w.message}`;

  // The schedule notes bell, its pop-out list and the dismissed-notes
  // storage were removed (they got in the way of dragging bars around).
  // The scheduler still computes warnings; the only place they surface now
  // is the weekly check-in preview, which uses this to decide what counts
  // as "worth surfacing" before you accept a whole-schedule shift.
  const SERIOUS_WARNING_TYPES = new Set([
    "target_unreachable",
  ]);

  // Compute active survey reminders: those whose survey date has arrived
  // (today or earlier) AND haven't been dismissed yet AND install hasn't
  // already happened.
  const activeReminders = useMemo(() => {
    const today = dayKey(new Date());
    const out = [];
    scheduled.forEach(job => {
      const surveyTask = job.tasks?.find(t => t.stage === "final_survey");
      const installTask = job.tasks?.find(t => t.stage === "install");
      if (!surveyTask || !installTask) return;
      const surveyKey = dayKey(surveyTask.start);
      const dismissKey = `${job.id}:${surveyKey}`;
      if (dismissedReminders[dismissKey]) return;
      // Only show if survey date has arrived and install hasn't passed
      if (surveyKey <= today && dayKey(installTask.start) >= today) {
        out.push({
          jobId: job.id,
          jobName: job.name,
          surveyDate: surveyTask.start,
          installDate: installTask.start,
          dismissKey,
        });
      }
    });
    return out;
  }, [scheduled, dismissedReminders]);

  // Survey reminders no longer auto-pop on load — same reasoning as the
  // warnings modal above. The badge (reminderCount in the header) still
  // shows how many are outstanding; opening the list is a deliberate click.

  // Figure out whether the floor board has recorded anything since the last
  // variance review, and if so, which job it says was actually on the bench
  // most recently (the one with the most tapped cabinets on the latest
  // recorded day). That job becomes the "anchor" for the SAME offset math
  // applyWeeklyUpdate already uses for the manual check-in — today vs. where
  // the scheduler currently has that job's bench start.
  //
  // Gated to once a week (Monday 6:30am) rather than continuous: a single
  // rough day on the floor shouldn't nudge the whole schedule mid-week — this
  // gives the workshop the rest of the week to catch back up on its own, and
  // only asks "where are we" once, at the start of the next week.
  const varianceReview = useMemo(() => {
    const empty = { unreviewedDays: 0, anchorJobId: null, anchorJobName: "", offsetDays: 0, latestDate: null, notes: [] };
    // Compare as plain ISO date strings (lastVarianceReviewDate has no time
    // component) so a review actioned any time Monday closes the gate for
    // the rest of that week, rather than re-opening later the same day.
    const gateDate = fmtISO(mostRecentMondayGate(new Date()));
    const gateOpen = !settings.lastVarianceReviewDate || settings.lastVarianceReviewDate < gateDate;
    if (!gateOpen) return empty;

    const floorDates = Object.keys(floorActuals).sort();
    if (!floorDates.length) return empty;
    const unreviewed = floorDates.filter(d => !settings.lastVarianceReviewDate || d > settings.lastVarianceReviewDate);
    if (!unreviewed.length) return empty;

    // Notes the floor board logged on any day covered by this review —
    // read-only context alongside the offset, never itself a trigger for
    // anything.
    const notes = unreviewed.flatMap(d => (floorActuals[d]?.notes || []).map(text => ({ date: d, text })));

    const latestDate = unreviewed[unreviewed.length - 1];
    const benchTaps = floorActuals[latestDate]?.bench || {};
    let anchorJobId = null, anchorCount = -1;
    Object.entries(benchTaps).forEach(([jobId, count]) => {
      if (count > anchorCount) { anchorCount = count; anchorJobId = jobId; }
    });
    if (!anchorJobId) return { ...empty, unreviewedDays: unreviewed.length, latestDate, notes };

    const anchorJob = scheduled.find(j => j.id === anchorJobId);
    const benchTask = anchorJob?.tasks?.find(t => t.stage === "bench");
    if (!benchTask) return { ...empty, unreviewedDays: unreviewed.length, latestDate, notes };

    const latest = parseISO(latestDate);
    latest.setHours(0, 0, 0, 0);
    const schedOnly = new Date(benchTask.start.getTime());
    schedOnly.setHours(0, 0, 0, 0);
    const offsetDays = diffDays(latest, schedOnly);

    return { unreviewedDays: unreviewed.length, anchorJobId, anchorJobName: anchorJob.name, offsetDays, latestDate, notes };
  }, [floorActuals, settings.lastVarianceReviewDate, scheduled]);

  // Only worth surfacing if there's an actual mismatch to look at, OR the
  // floor left a note — a day that hit its target exactly but still had a
  // note worth reading (e.g. "close call, needed the extra hour") shouldn't
  // go unseen just because it didn't move the schedule.
  const varianceCount = (varianceReview.notes.length > 0 || (varianceReview.anchorJobId && varianceReview.offsetDays !== 0))
    ? varianceReview.unreviewedDays
    : 0;

  // Dry-run preview of what accepting the variance would change: which jobs'
  // install dates would move, and whether any NEW serious warnings would
  // appear. Nothing here touches real state — it's a hypothetical scheduleJobs
  // run purely for display, computed only while the review modal is open.
  const variancePreview = useMemo(() => {
    if (!showVarianceReview) return null;
    if (!varianceReview.anchorJobId || varianceReview.offsetDays === 0) return null;
    const newStartDate = fmtISO(addDays(parseISO(settings.startDate), varianceReview.offsetDays));
    const hypothetical = scheduleJobs(jobs, holidaySet, { ...settings, startDate: newStartDate, historyStartDate: settings.historyStartDate || settings.startDate });

    const moved = [];
    hypothetical.scheduled.forEach(job => {
      const before = scheduled.find(j => j.id === job.id);
      const installBefore = before?.tasks?.find(t => t.stage === "install");
      const installAfter = job.tasks?.find(t => t.stage === "install");
      if (!installBefore || !installAfter) return;
      // An install that's already happened is history — it isn't "moving",
      // whatever the arithmetic says.
      if (dayKey(installBefore.start) < dayKey(new Date())) return;
      const days = diffDays(installAfter.start, installBefore.start);
      if (days !== 0) {
        moved.push({ jobId: job.id, jobName: job.name, days, before: installBefore.start, after: installAfter.start });
      }
    });
    moved.sort((a, b) => Math.abs(b.days) - Math.abs(a.days));

    const beforeFP = new Set(warnings.filter(w => SERIOUS_WARNING_TYPES.has(w.type)).map(fingerprintFor));
    const newSerious = hypothetical.warnings.filter(w =>
      SERIOUS_WARNING_TYPES.has(w.type) && !beforeFP.has(fingerprintFor(w))
    );

    return { moved, newSerious, newStartDate };
  }, [showVarianceReview, varianceReview, jobs, holidaySet, settings, scheduled, warnings]);

  // Apply a weekly real-world check-in. Given today's date and the job that's
  // currently on the bench, compute the offset between where the scheduler had
  // that job and reality, then shift the global startDate by that offset so
  // every job slides forward (or back) by the same amount.
  const applyWeeklyUpdate = ({ benchJobId, machiningJobId, asOfDate, extraSettings }) => {
    if (!benchJobId && !machiningJobId) return;
    // Anchor on the bench job if given (more reliable), otherwise machining.
    const anchorJobId = benchJobId || machiningJobId;
    const anchorJob = scheduled.find(j => j.id === anchorJobId);
    if (!anchorJob) return;
    // "Today" defaults to right now (the manual check-in flow) — but the
    // variance review passes the actual floor-board date it previewed
    // against, so Accept applies exactly the offset that was shown, even if
    // the review happens a day or two after the floor data was recorded.
    const today = asOfDate ? new Date(asOfDate.getTime()) : new Date();
    today.setHours(0, 0, 0, 0);
    let scheduledStart;
    if (benchJobId) {
      const benchTask = anchorJob.tasks?.find(t => t.stage === "bench");
      if (!benchTask) return;
      scheduledStart = new Date(benchTask.start.getTime());
    } else {
      const machTask = anchorJob.tasks?.find(t => t.stage === "machining");
      if (!machTask) return;
      scheduledStart = new Date(machTask.start.getTime());
    }
    scheduledStart.setHours(0, 0, 0, 0);
    const offset = diffDays(today, scheduledStart);
    if (offset === 0) {
      setSettings({ ...settings, lastUpdateDate: fmtISO(today), ...extraSettings });
      return;
    }
    const newStartDate = addDays(parseISO(settings.startDate), offset);
    setSettings({
      ...settings,
      startDate: fmtISO(newStartDate),
      historyStartDate: settings.historyStartDate || settings.startDate,
      lastUpdateDate: fmtISO(today),
      ...extraSettings,
    });
  };

  // Parse a natural-language status update like:
  //   "Mr Smith started on the bench Friday and Mr Jones started machining today"
  // Returns { updates: [{jobId, jobName, stage, actualDate}], unparsed: [clause] }
  const parseStatusUpdate = (text) => {
    const updates = [];
    const unparsed = [];
    if (!text || !text.trim()) return { updates, unparsed };

    // Split on " and ", commas, semicolons, periods, " then " — these are clause boundaries
    const clauses = text.split(/\s+and\s+|,|;|\.\s+|\s+then\s+/i).map(c => c.trim()).filter(Boolean);

    for (const clause of clauses) {
      const lower = clause.toLowerCase();

      // Find which job is mentioned by looking for any job name (or distinctive
      // word from it) in the clause
      let matchedJob = null;
      let bestMatchLen = 0;
      for (const j of scheduled) {
        if (!j.name) continue;
        const jn = j.name.toLowerCase();
        // Try whole-name match first
        if (lower.includes(jn) && jn.length > bestMatchLen) {
          matchedJob = j;
          bestMatchLen = jn.length;
          continue;
        }
        // Then try matching distinctive name fragments (e.g. "smith" matches "Smith Kitchen")
        const namePieces = jn.split(/\s+/).filter(p => p.length >= 3 && !["the", "and", "kitchen", "living", "room", "house", "pantry", "utility", "bathrooms", "bathroom", "laundry", "office", "wic"].includes(p));
        for (const piece of namePieces) {
          const wordRegex = new RegExp(`\\b${piece}\\b`, "i");
          if (wordRegex.test(clause) && piece.length > bestMatchLen) {
            matchedJob = j;
            bestMatchLen = piece.length;
          }
        }
      }

      // Find which stage is mentioned
      let stage = null;
      if (/\bmachin/i.test(clause)) stage = "machining";
      else if (/\bbench/i.test(clause)) stage = "bench";
      else if (/\bfinish/i.test(clause)) stage = "finishing";
      else if (/\bre-?assembl/i.test(clause)) stage = "reassembly";
      else if (/\binstall/i.test(clause) || /\bfit/i.test(clause)) stage = "install";

      // Find the date phrase
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      let actualDate = null;
      if (/\btoday\b|\bthis (?:morning|afternoon)\b/i.test(clause)) {
        actualDate = new Date(today.getTime());
      } else if (/\byesterday\b/i.test(clause)) {
        actualDate = addDays(today, -1);
      } else if (/\btomorrow\b/i.test(clause)) {
        actualDate = addDays(today, 1);
      } else {
        // Day names: monday, tuesday, etc.
        // Default to "most recent past instance" but flip to future if the
        // clause uses future-tense language ("will", "starting", "begins").
        const dayMatch = lower.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/);
        if (dayMatch) {
          const targetDow = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"].indexOf(dayMatch[1]);
          const todayDow = today.getDay();
          const isFutureTense = /\b(will|begins?|gonna|going to)\b/i.test(clause)
                                || /\bnext\b/i.test(clause);
          if (isFutureTense) {
            // Future: next occurrence of that day
            let diff = targetDow - todayDow;
            if (diff <= 0) diff += 7;
            actualDate = addDays(today, diff);
          } else {
            // Past: most recent instance of that day
            let diff = todayDow - targetDow;
            if (diff <= 0) diff += 7;
            actualDate = addDays(today, -diff);
          }
        }
        // Explicit dd/mm or dd/mm/yy
        if (!actualDate) {
          const ddmm = clause.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
          if (ddmm) {
            const d = parseInt(ddmm[1]);
            const m = parseInt(ddmm[2]) - 1;
            let y = ddmm[3] ? parseInt(ddmm[3]) : today.getFullYear();
            if (y < 100) y += 2000;
            actualDate = new Date(y, m, d);
          }
        }
      }
      // Default date = today if "started" or "starting" or "started today" implied
      if (!actualDate && (/\bstart/i.test(clause) || /\bon the\b/i.test(clause))) {
        actualDate = new Date(today.getTime());
      }

      if (matchedJob && stage && actualDate) {
        updates.push({
          jobId: matchedJob.id,
          jobName: matchedJob.name,
          stage,
          actualDate,
        });
      } else {
        unparsed.push({
          clause,
          reason: !matchedJob ? "couldn't find a matching job"
                : !stage ? "couldn't find a stage (bench/machining/etc.)"
                : "couldn't find a date",
        });
      }
    }
    return { updates, unparsed };
  };

  // Take parsed updates and apply them as a startDate shift.
  // We use the FIRST update as the anchor (bench preferred, then machining).
  const applyParsedUpdates = (updates) => {
    if (!updates || updates.length === 0) return null;
    // Prefer a bench update as the anchor (more reliable), else machining
    const benchUpdate = updates.find(u => u.stage === "bench");
    const machUpdate = updates.find(u => u.stage === "machining");
    const anchor = benchUpdate || machUpdate || updates[0];
    const anchorJob = scheduled.find(j => j.id === anchor.jobId);
    if (!anchorJob) return null;
    const anchorTask = anchorJob.tasks?.find(t => t.stage === anchor.stage);
    if (!anchorTask) return null;
    const scheduledStart = new Date(anchorTask.start.getTime());
    scheduledStart.setHours(0, 0, 0, 0);
    const actualStart = new Date(anchor.actualDate.getTime());
    actualStart.setHours(0, 0, 0, 0);
    const offset = diffDays(actualStart, scheduledStart);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (offset === 0) {
      setSettings({ ...settings, lastUpdateDate: fmtISO(today) });
      return { offset: 0, anchor };
    }
    const newStartDate = addDays(parseISO(settings.startDate), offset);
    setSettings({
      ...settings,
      startDate: fmtISO(newStartDate),
      historyStartDate: settings.historyStartDate || settings.startDate,
      lastUpdateDate: fmtISO(today),
    });
    return { offset, anchor };
  };

  const addJob = () => {
    const j = newJob();
    setDragFreeze(null);
    setJobs(prev => [...prev, j]);
    setEditingJobId(j.id);
  };

  const updateJob = (id, patch) => {
    // Use the functional form so rapid successive updates (e.g. typing into a
    // text field) always see the latest state, not a stale closure value.
    // A real content edit — not a Gantt-bar gesture — so any drag-freeze in
    // effect is no longer relevant; let normal auto-flow resume.
    setDragFreeze(null);
    setJobs(prev => prev.map(j => j.id === id ? { ...j, ...patch } : j));
  };

  // Used only by onStageDrag/onStageResize/onStageReset — deliberately does
  // NOT clear dragFreeze (see its definition), since those are exactly the
  // gestures the freeze exists to protect.
  const dragUpdateJob = (id, patch) => {
    setJobs(prev => prev.map(j => j.id === id ? { ...j, ...patch } : j));
  };

  // Snapshot every OTHER job's currently-rendered bench/finishing position as
  // a session-only synthetic override, so the shared-capacity search can't
  // reflow them just because this one job's stage moved. Only freezes jobs
  // that aren't already really overridden (nothing to protect there — they
  // already hold their position regardless).
  const freezeOtherJobs = (exceptJobId) => {
    const freeze = { ...(dragFreeze || {}) };
    // The job being dragged must not stay frozen from an EARLIER drag. The
    // freeze accumulates through a session, and an old synthetic bench/
    // finishing position for this job would silently override the date it
    // is being dropped on right now (spread over the job's real pins in the
    // `scheduled` memo), snapping the bar straight back — the "won't stay
    // where I put it" bug for any job whose bench/finishing wasn't pinned.
    delete freeze[exceptJobId];
    scheduled.forEach(j => {
      if (j.id === exceptJobId) return;
      const entry = { ...(freeze[j.id] || {}) };
      const benchTask = j.tasks?.find(t => t.stage === "bench");
      if (benchTask && !j.benchOverride) {
        entry.benchOverride = dayKey(benchTask.start);
        entry.benchDaysOverride = benchTask.days;
        entry.benchOverrideUsed = benchTask.startSlot?.used || 0;
      }
      const finishTask = j.tasks?.find(t => t.stage === "finishing");
      if (finishTask && !j.finishingOverride) {
        entry.finishingOverride = dayKey(finishTask.start);
        entry.finishingDaysOverride = finishTask.days;
        entry.finishingOverrideUsed = finishTask.startSlot?.used || 0;
      }
      if (Object.keys(entry).length) freeze[j.id] = entry;
    });
    setDragFreeze(freeze);
  };

  const deleteJob = (id) => {
    if (confirm("Delete this job?")) {
      setDragFreeze(null);
      setJobs(prev => prev.filter(j => j.id !== id));
      if (editingJobId === id) setEditingJobId(null);
    }
  };

  const [exportText, setExportText] = useState(null); // when set, shows export modal with raw JSON

  const exportData = () => {
    const data = JSON.stringify({ jobs, settings }, null, 2);
    // Try the download route first
    try {
      const blob = new Blob([data], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `evie-willow-schedule-${fmtISO(new Date())}.json`;
      // Must be in the DOM to be clickable in some browsers / sandboxes
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // Give browsers a moment, then revoke
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.error("Download failed:", err);
    }
    // ALWAYS also open the export modal as a guaranteed fallback —
    // user can copy from there if the download didn't actually trigger.
    setExportText(data);
  };

  const importData = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const data = JSON.parse(ev.target.result);
        if (data.jobs) { setDragFreeze(null); setJobs(data.jobs); }
        if (data.settings) setSettings(data.settings);
      } catch (err) { alert("Invalid file"); }
    };
    reader.readAsText(file);
  };

  if (loading) {
    return <div style={styles.loading}>Loading workshop schedule…</div>;
  }

  if (IS_BOARD) {
    return <FloorBoard scheduled={scheduled} dayLayout={dayLayout} jobs={jobs} />;
  }

  return (
    <div style={styles.app}>
      <Header
        onAddJob={addJob}
        onSettings={() => setShowSettings(true)}
        onWhatIf={() => setShowWhatIf(true)}
        onExport={exportData}
        onImport={importData}
        jobCount={jobs.length}
        onShowRateReview={() => setShowRateReview(true)}
        reminderCount={activeReminders.length}
        onShowReminders={() => setShowReminders(true)}
        onWeeklyUpdate={() => setShowWeeklyUpdate(true)}
        lastUpdateDate={settings.lastUpdateDate}
        varianceCount={varianceCount}
        onShowVarianceReview={() => setShowVarianceReview(true)}
        canUndo={historyStack.length > 0}
        canRedo={redoStack.length > 0}
        onUndo={undo}
        onRedo={redo}
      />

      {IS_READONLY && (
        <div style={{
          padding: "8px 24px",
          background: "#3a342c",
          color: "#faf6ec",
          fontSize: 11,
          letterSpacing: "0.12em",
          textAlign: "center",
          textTransform: "uppercase",
          fontWeight: 500,
        }}>
          Read-only · workshop view
        </div>
      )}

      {/* Status update prompt bar - only when editing */}
      {!IS_READONLY && (<>
      <div style={styles.updatePromptBar}>
        <div style={styles.updatePromptLabel}>
          <Calendar size={13} style={{ color: "#7a8b6f" }} />
          <span>What's happening today?</span>
        </div>
        <input
          type="text"
          style={styles.updatePromptInput}
          placeholder='e.g. "Smith Kitchen started on the bench today and Jones started machining today"'
          value={updatePromptText}
          onChange={e => setUpdatePromptText(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter") {
              const { updates, unparsed } = parseStatusUpdate(updatePromptText);
              if (updates.length === 0) {
                setUpdateFeedback({
                  ok: false,
                  message: `Couldn't understand that. Try mentioning a job name + a stage (bench/machining) + a date.`,
                  updates: [],
                  unparsed,
                });
                return;
              }
              const result = applyParsedUpdates(updates);
              if (result) {
                setUpdateFeedback({
                  ok: true,
                  message: result.offset === 0
                    ? `Schedule is bang on. Recorded ${updates.length} update${updates.length === 1 ? "" : "s"}.`
                    : result.offset > 0
                    ? `Schedule was ${result.offset} day${result.offset === 1 ? "" : "s"} behind reality — slid everything forward.`
                    : `Schedule was ${Math.abs(result.offset)} day${result.offset === -1 ? "" : "s"} ahead — slid everything back.`,
                  updates,
                  unparsed,
                  offset: result.offset,
                });
                setUpdatePromptText("");
              }
            }
          }}
        />
        <button
          style={styles.btnPrimarySm}
          disabled={!updatePromptText.trim()}
          onClick={() => {
            const { updates, unparsed } = parseStatusUpdate(updatePromptText);
            if (updates.length === 0) {
              setUpdateFeedback({
                ok: false,
                message: `Couldn't understand that. Try mentioning a job name + a stage (bench/machining) + a date.`,
                updates: [],
                unparsed,
              });
              return;
            }
            const result = applyParsedUpdates(updates);
            if (result) {
              setUpdateFeedback({
                ok: true,
                message: result.offset === 0
                  ? `Schedule is bang on. Recorded ${updates.length} update${updates.length === 1 ? "" : "s"}.`
                  : result.offset > 0
                  ? `Schedule was ${result.offset} day${result.offset === 1 ? "" : "s"} behind reality — slid everything forward.`
                  : `Schedule was ${Math.abs(result.offset)} day${result.offset === -1 ? "" : "s"} ahead — slid everything back.`,
                updates,
                unparsed,
                offset: result.offset,
              });
              setUpdatePromptText("");
            }
          }}
        >Apply</button>
        {updateFeedback && (
          <button
            style={{ ...styles.iconBtn, color: "#9b8f7e" }}
            onClick={() => setUpdateFeedback(null)}
            title="Dismiss"
          >
            <X size={14} />
          </button>
        )}
      </div>
      {updateFeedback && (
        <div style={{
          padding: "8px 24px",
          fontSize: 11,
          background: updateFeedback.ok ? "#ecf0e2" : "#f5e3dc",
          color: updateFeedback.ok ? "#5a6e50" : "#a5614f",
          borderBottom: "1px solid #d9cfba",
        }}>
          <strong>{updateFeedback.message}</strong>
          {updateFeedback.updates && updateFeedback.updates.length > 0 && (
            <span style={{ marginLeft: 10, color: "#7a6a55" }}>
              Updated: {updateFeedback.updates.map(u =>
                `${u.jobName} → ${u.stage} ${fmtUK(u.actualDate)}`
              ).join(" · ")}
            </span>
          )}
          {updateFeedback.unparsed && updateFeedback.unparsed.length > 0 && (
            <span style={{ marginLeft: 10, color: "#a5614f", fontStyle: "italic" }}>
              · Didn't parse: {updateFeedback.unparsed.map(u => `"${u.clause}" (${u.reason})`).join("; ")}
            </span>
          )}
        </div>
      )}
      </>)}{/* end of !IS_READONLY conditional */}

      <div style={styles.main}>
        <JobList
          jobs={scheduled}
          editingJobId={editingJobId}
          setEditingJobId={setEditingJobId}
          updateJob={updateJob}
          deleteJob={deleteJob}
        />
        <GanttView
          jobs={scheduled}
          startDate={parseISO(settings.startDate)}
          holidays={holidaySet}
          fitterHolidays={settings.fitterHolidays || []}
          onStageDrag={(jobId, stage, isoDate, usedFraction) => {
            const cfg = DRAGGABLE_STAGES[stage];
            if (!cfg) return;
            freezeOtherJobs(jobId);
            // Dragging one stage is a statement about the whole job's
            // production chain, not just that one bar — clear the OTHER
            // stages' own date pins (duration overrides stay untouched) so
            // they re-chain naturally off this new position. The row's
            // position in the Gantt follows for free: it's sorted by each
            // job's own earliest computed stage date, which just updated.
            dragUpdateJob(jobId, stageDatePatch(stage, isoDate, usedFraction));
          }}
          onStageResize={(jobId, stage, days) => {
            const cfg = DRAGGABLE_STAGES[stage];
            if (!cfg) return;
            freezeOtherJobs(jobId);
            dragUpdateJob(jobId, { [cfg.daysField]: days });
          }}
          onStageReset={(jobId, stage) => {
            const cfg = DRAGGABLE_STAGES[stage];
            if (!cfg) return;
            freezeOtherJobs(jobId);
            const patch = { [cfg.dateField]: "", [cfg.daysField]: 0 };
            if (cfg.usedField) patch[cfg.usedField] = 0;
            dragUpdateJob(jobId, patch);
          }}
          onToggleLock={(jobId, scheduledJob) => {
            // When locking: snapshot the current install date, duration, and fitter
            // onto the job so the scheduler keeps them stable.
            const job = jobs.find(j => j.id === jobId);
            if (!job) return;
            if (job.locked) {
              // Unlocking — just clear the flag (keep overrides so the date doesn't jump)
              updateJob(jobId, { locked: false });
            } else {
              // Locking — snapshot current schedule values from the rendered job
              const installTask = scheduledJob?.tasks?.find(t => t.stage === "install");
              if (!installTask) {
                updateJob(jobId, { locked: true });
                return;
              }
              updateJob(jobId, {
                locked: true,
                installOverride: dayKey(installTask.start),
                installDaysOverride: Math.ceil(installTask.days),
                installer: installTask.installer || job.installer,
              });
            }
          }}
          onDeliveryDrag={(jobId, isoDate) => {
            updateJob(jobId, { deliveryDate: isoDate });
          }}
          onReorderJobs={(draggedJobId, newRank) => {
            // A real, committed change — not a bar-drag preview — so any
            // drag-freeze in effect is no longer relevant. Only the dragged
            // job's own data changes here — never any other job's — so one
            // drag can never reshuffle jobs you didn't touch.
            setDragFreeze(null);
            setJobs(prev => prev.map(j => {
              if (j.id !== draggedJobId) return j;
              const patch = { priorityRank: newRank };
              // The whole point of dragging a job's name is to let its
              // production flow automatically at its new priority — a
              // leftover manual pin on any of these stages (from an
              // earlier bar-drag) would keep the job locked to its old
              // date and silently make the reorder do nothing. Install is
              // deliberately untouched: that's the customer commitment,
              // set manually, separately.
              ["machining", "bench", "finishing", "reassembly"].forEach(stage => {
                const cfg = DRAGGABLE_STAGES[stage];
                patch[cfg.dateField] = "";
                patch[cfg.daysField] = 0;
                if (cfg.usedField) patch[cfg.usedField] = 0;
              });
              return { ...j, ...patch };
            }));
          }}
        />
      </div>

      {showRateReview && (
        <RateReviewModal
          floorActuals={floorActuals}
          jobs={jobs}
          onClose={() => setShowRateReview(false)}
        />
      )}

      {showReminders && activeReminders.length > 0 && (
        <RemindersModal
          reminders={activeReminders}
          onDismissOne={(key) => {
            setDismissedReminders({ ...dismissedReminders, [key]: true });
          }}
          onDismissAll={() => {
            const all = { ...dismissedReminders };
            activeReminders.forEach(r => { all[r.dismissKey] = true; });
            setDismissedReminders(all);
            setShowReminders(false);
          }}
          onClose={() => setShowReminders(false)}
        />
      )}

      {showWeeklyUpdate && (
        <WeeklyUpdateModal
          jobs={scheduled}
          lastUpdateDate={settings.lastUpdateDate}
          onApply={(payload) => {
            applyWeeklyUpdate(payload);
            setShowWeeklyUpdate(false);
          }}
          onClose={() => setShowWeeklyUpdate(false)}
        />
      )}

      {showVarianceReview && (
        <VarianceReviewModal
          review={varianceReview}
          preview={variancePreview}
          onAccept={() => {
            // lastVarianceReviewDate records WHEN this week's check was
            // actioned (closing the weekly gate) — asOfDate keeps the offset
            // math anchored to the floor data actually being reviewed.
            applyWeeklyUpdate({
              benchJobId: varianceReview.anchorJobId,
              asOfDate: parseISO(varianceReview.latestDate),
              extraSettings: { lastVarianceReviewDate: fmtISO(new Date()) },
            });
            setShowVarianceReview(false);
          }}
          onDismiss={() => {
            setSettings({ ...settings, lastVarianceReviewDate: fmtISO(new Date()) });
            setShowVarianceReview(false);
          }}
          onClose={() => setShowVarianceReview(false)}
        />
      )}

      {exportText !== null && (
        <ExportTextModal text={exportText} onClose={() => setExportText(null)} />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          setSettings={setSettings}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showWhatIf && (
        <WhatIfModal
          existingJobs={jobs}
          holidays={holidaySet}
          settings={settings}
          onClose={() => setShowWhatIf(false)}
          onConvertToJob={(hypoJob) => {
            setDragFreeze(null);
            setJobs([...jobs, hypoJob]);
            setEditingJobId(hypoJob.id);
            setShowWhatIf(false);
          }}
        />
      )}
    </div>
  );
}

function Header({ onAddJob, onSettings, onWhatIf, onExport, onImport, jobCount, onShowRateReview, reminderCount, onShowReminders, onWeeklyUpdate, lastUpdateDate, varianceCount, onShowVarianceReview, canUndo, canRedo, onUndo, onRedo }) {
  const fileRef = useRef(null);
  // Show "needs check-in" hint if the last update was more than 7 days ago, or never
  const needsCheckin = (() => {
    if (!lastUpdateDate) return true;
    const last = parseISO(lastUpdateDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - last) / MS_DAY);
    return diff >= 7;
  })();
  return (
    <header style={styles.header}>
      <div>
        <div style={styles.brand}>EVIE WILLOW</div>
        <div style={styles.subbrand}>Workshop Production Schedule · {jobCount} jobs</div>
      </div>
      <div style={styles.headerActions}>
        {!IS_READONLY && (
          <>
            <button
              style={{ ...styles.btnGhost, opacity: canUndo ? 1 : 0.4, cursor: canUndo ? "pointer" : "default" }}
              onClick={onUndo}
              disabled={!canUndo}
              title="Undo"
            >
              <Undo2 size={14} />
            </button>
            <button
              style={{ ...styles.btnGhost, opacity: canRedo ? 1 : 0.4, cursor: canRedo ? "pointer" : "default" }}
              onClick={onRedo}
              disabled={!canRedo}
              title="Redo"
            >
              <Redo2 size={14} />
            </button>
          </>
        )}
        <button
          style={needsCheckin ? styles.btnWarning : styles.btnGhost}
          onClick={onWeeklyUpdate}
          title={needsCheckin ? "Weekly check-in due" : "Weekly check-in"}
        >
          <Calendar size={14} />
          <span style={{ marginLeft: 4 }}>Check-in</span>
        </button>
        {reminderCount > 0 && (
          <button style={styles.btnReminder} onClick={onShowReminders} title="Survey reminders">
            <span style={{ fontSize: 13 }}>📋</span>
            <span style={{ marginLeft: 4 }}>{reminderCount}</span>
          </button>
        )}
        {varianceCount > 0 && (
          <button style={styles.btnReminder} onClick={onShowVarianceReview} title="Weekly floor board review">
            <span style={{ fontSize: 13 }}>📊</span>
            <span style={{ marginLeft: 4 }}>{varianceCount}</span>
          </button>
        )}
        <button style={styles.btnSecondary} onClick={onWhatIf}>
          <Calendar size={14} /> Quote a Job
        </button>
        <button style={styles.btnPrimary} onClick={onAddJob}>
          <Plus size={14} /> New Job
        </button>
        <button style={styles.btnGhost} onClick={onExport} title="Export">
          <Download size={14} />
        </button>
        <button style={styles.btnGhost} onClick={() => fileRef.current.click()} title="Import">
          <Upload size={14} />
        </button>
        <input
          type="file"
          ref={fileRef}
          accept=".json"
          style={{ display: "none" }}
          onChange={onImport}
        />
        <button style={styles.btnGhost} onClick={onShowRateReview} title="Rate review — assumed vs actual cabinets/day">
          <TrendingUp size={14} />
        </button>
        <button style={styles.btnGhost} onClick={onSettings} title="Settings">
          <Settings size={14} />
        </button>
      </div>
    </header>
  );
}

function ExportTextModal({ text, onClose }) {
  const [copied, setCopied] = useState(false);
  const textareaRef = useRef(null);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      // Fallback: select all and let user Ctrl+C
      if (textareaRef.current) {
        textareaRef.current.select();
        try {
          document.execCommand("copy");
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch (e) { /* user will copy manually */ }
      }
    }
  };

  const handleDownload = () => {
    try {
      const blob = new Blob([text], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `evie-willow-schedule.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      alert("Download failed. Use Copy to clipboard instead.");
    }
  };

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={{ ...styles.modal, width: 640, maxHeight: "85vh" }} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span>Export schedule data</span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={{ ...styles.modalBody, paddingTop: 12 }}>
          <div style={{ fontSize: 11, color: "#7a6a55", marginBottom: 12, lineHeight: 1.6 }}>
            Below is your full schedule as JSON. Three ways to use it:
            <br /><br />
            <strong>1.</strong> Click <strong>Copy to clipboard</strong>, then paste into a text file
            (Notepad → File → Save As → name it <em>eviewillow.json</em> → set "Save as type" to <em>All files</em>).
            <br />
            <strong>2.</strong> Click <strong>Download file</strong> to save directly (if your browser allows it).
            <br />
            <strong>3.</strong> Or paste this JSON straight into the Vercel scheduler's import dialog if it accepts pasted text.
          </div>
          <textarea
            ref={textareaRef}
            value={text}
            readOnly
            onClick={e => e.target.select()}
            style={{
              width: "100%",
              height: 280,
              fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace",
              fontSize: 10,
              padding: 10,
              border: "1px solid #d9cfba",
              borderRadius: 3,
              background: "#fffefb",
              color: "#3a342c",
              resize: "vertical",
              boxSizing: "border-box",
            }}
          />
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <button
              style={{ ...styles.btnPrimary, flex: 1, justifyContent: "center" }}
              onClick={handleCopy}
            >
              {copied ? "✓ Copied!" : "📋 Copy to clipboard"}
            </button>
            <button
              style={{ ...styles.btnSecondary, flex: 1, justifyContent: "center" }}
              onClick={handleDownload}
            >
              <Download size={13} style={{ marginRight: 4 }} /> Download file
            </button>
            <button style={{ ...styles.btnGhost, justifyContent: "center", padding: "9px 14px" }} onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function VarianceReviewModal({ review, preview, onAccept, onDismiss, onClose }) {
  const fmtShort = (d) => d ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—";
  const latestLabel = review.latestDate ? fmtShort(parseISO(review.latestDate)) : "—";

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={{ ...styles.modal, width: 560, maxHeight: "85vh" }} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 14 }}>📊</span>
            Floor board variance
          </span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={{ ...styles.modalBody, paddingTop: 12 }}>
          {review.notes.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: "#3a342c", marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.05em" }}>
                Notes from the floor
              </div>
              {review.notes.map((n, i) => (
                <div key={i} style={{ background: "#fdfaf2", border: "1px dashed #c89072", borderRadius: 3, padding: "8px 10px", fontSize: 12, color: "#7a6a55", lineHeight: 1.5, marginBottom: 6 }}>
                  <span style={{ color: "#9b8f7e", fontSize: 10, display: "block", marginBottom: 2 }}>{fmtShort(parseISO(n.date))}</span>
                  {n.text}
                </div>
              ))}
            </div>
          )}
          {!review.anchorJobId ? (
            <div style={{ fontSize: 12, color: "#7a6a55", lineHeight: 1.6 }}>
              {review.notes.length > 0
                ? "Nothing in the floor board's activity points to a specific job on the bench to compare against, so there's no schedule change to consider — just the note above."
                : `The floor board has recorded activity as of ${latestLabel}, but nothing in it points to a specific job on the bench to compare against. Nothing to review.`}
            </div>
          ) : review.offsetDays === 0 ? (
            <div style={{ fontSize: 12, color: "#7a6a55", lineHeight: 1.6 }}>
              As of {latestLabel}, the floor board shows <strong>{review.anchorJobName}</strong> on the bench — exactly where the schedule already has it. No change needed.
            </div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: "#3a342c", marginBottom: 10, lineHeight: 1.6 }}>
                As of <strong>{latestLabel}</strong>, the floor board shows <strong>{review.anchorJobName}</strong> was the main job on the bench that day. The schedule has that job's bench starting{" "}
                {review.offsetDays > 0
                  ? <>{review.offsetDays} day{review.offsetDays === 1 ? "" : "s"} earlier than that</>
                  : <>{Math.abs(review.offsetDays)} day{review.offsetDays === -1 ? "" : "s"} later than that</>}.
              </div>
              <div style={{ fontSize: 11, color: "#7a6a55", marginBottom: 16, lineHeight: 1.55 }}>
                Accepting will shift the whole schedule {review.offsetDays > 0 ? "forward" : "back"} by {Math.abs(review.offsetDays)} day{Math.abs(review.offsetDays) === 1 ? "" : "s"} — same as a manual check-in, just anchored on what the floor actually taped in. Nothing changes until you press Accept.
              </div>

              {preview && (
                <>
                  <div style={{ fontSize: 11, fontWeight: 600, color: "#3a342c", marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.05em" }}>
                    What would move
                  </div>
                  {preview.moved.length === 0 ? (
                    <div style={{ fontSize: 12, color: "#5a6e50", marginBottom: 14 }}>No install dates would move.</div>
                  ) : (
                    <div style={{ marginBottom: 14, maxHeight: 180, overflowY: "auto" }}>
                      {preview.moved.map(m => (
                        <div key={m.jobId} style={styles.warningItemRow}>
                          <span style={{ flex: 1, fontSize: 12, color: "#3a342c" }}>{m.jobName}</span>
                          <span style={{ fontSize: 11, color: "#7a6a55" }}>
                            {fmtShort(m.before)} → {fmtShort(m.after)} ({m.days > 0 ? "+" : ""}{m.days}d)
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {preview.newSerious.length > 0 && (
                    <div style={{ marginBottom: 14 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "#a5614f", marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.05em" }}>
                        New warnings this would introduce
                      </div>
                      {preview.newSerious.map((w, i) => (
                        <div key={i} style={styles.warningItemRow}>
                          <span style={{ ...styles.warningTypeTag, background: warningColorFor(w.type) }}>
                            {warningLabelFor(w.type)}
                          </span>
                          <span style={{ flex: 1, fontSize: 12, color: "#3a342c", lineHeight: 1.5 }}>{w.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
            <button style={styles.btnGhost} onClick={onDismiss}>
              {review.anchorJobId && review.offsetDays !== 0 ? "Not now" : "OK"}
            </button>
            {review.anchorJobId && review.offsetDays !== 0 && (
              <button style={styles.btnPrimary} onClick={onAccept}>Accept &amp; shift schedule</button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function WeeklyUpdateModal({ jobs, lastUpdateDate, onApply, onClose }) {
  const [benchJobId, setBenchJobId] = useState("");
  const [machiningJobId, setMachiningJobId] = useState("");

  const today = new Date();
  const todayLabel = today.toLocaleDateString("en-GB", {
    weekday: "long", day: "numeric", month: "long", year: "numeric"
  });

  // Pre-compute scheduled bench/machining dates for each job so we can show
  // what the scheduler currently thinks
  const jobsWithStages = jobs
    .map(j => {
      const bench = j.tasks?.find(t => t.stage === "bench");
      const mach = j.tasks?.find(t => t.stage === "machining");
      return {
        id: j.id,
        name: j.name || "(unnamed)",
        benchStart: bench ? bench.start : null,
        machStart: mach ? mach.start : null,
      };
    })
    .filter(j => j.benchStart || j.machStart)
    .sort((a, b) => {
      const aD = a.benchStart || a.machStart;
      const bD = b.benchStart || b.machStart;
      return aD - bD;
    });

  const fmtShort = (d) => d ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "—";

  // Preview the shift that would happen
  let previewOffset = null;
  let previewAnchorName = "";
  let previewAnchorScheduled = null;
  if (benchJobId || machiningJobId) {
    const anchor = jobsWithStages.find(j => j.id === (benchJobId || machiningJobId));
    if (anchor) {
      previewAnchorName = anchor.name;
      previewAnchorScheduled = benchJobId ? anchor.benchStart : anchor.machStart;
      if (previewAnchorScheduled) {
        const todayOnly = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const schedOnly = new Date(previewAnchorScheduled.getFullYear(), previewAnchorScheduled.getMonth(), previewAnchorScheduled.getDate());
        previewOffset = Math.round((todayOnly - schedOnly) / MS_DAY);
      }
    }
  }

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={{ ...styles.modal, width: 520, maxHeight: "85vh" }} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Calendar size={14} style={{ color: "#7a8b6f" }} />
            Weekly check-in
          </span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={{ ...styles.modalBody, paddingTop: 12 }}>
          <div style={{ fontSize: 12, color: "#3a342c", marginBottom: 6, fontFamily: "'Cormorant Garamond', 'Georgia', serif" }}>
            Today is <strong>{todayLabel}</strong>
          </div>
          {lastUpdateDate && (
            <div style={{ fontSize: 10, color: "#9b8f7e", marginBottom: 14, fontStyle: "italic" }}>
              Last check-in: {(() => {
                const d = parseISO(lastUpdateDate);
                return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
              })()}
            </div>
          )}
          <div style={{ fontSize: 11, color: "#7a6a55", marginBottom: 16, lineHeight: 1.55 }}>
            Tell me what's actually happening on the workshop floor today.
            I'll shift the schedule forward or back so it matches reality.
          </div>

          <div style={styles.field}>
            <label style={styles.label}>Job on the bench right now</label>
            <select
              style={styles.input}
              value={benchJobId}
              onChange={e => setBenchJobId(e.target.value)}
            >
              <option value="">— pick a job —</option>
              {jobsWithStages.filter(j => j.benchStart).map(j => (
                <option key={j.id} value={j.id}>
                  {j.name} (scheduled bench: {fmtShort(j.benchStart)})
                </option>
              ))}
            </select>
          </div>

          <div style={styles.field}>
            <label style={styles.label}>Job starting machining today (optional)</label>
            <select
              style={styles.input}
              value={machiningJobId}
              onChange={e => setMachiningJobId(e.target.value)}
            >
              <option value="">— pick a job —</option>
              {jobsWithStages.filter(j => j.machStart).map(j => (
                <option key={j.id} value={j.id}>
                  {j.name} (scheduled machining: {fmtShort(j.machStart)})
                </option>
              ))}
            </select>
          </div>

          {previewOffset !== null && previewAnchorScheduled && (
            <div style={{
              marginTop: 14,
              padding: "10px 12px",
              background: previewOffset === 0 ? "#ecf0e2"
                        : previewOffset > 0 ? "#f5e7d4"
                        : "#e2eaf2",
              border: "1px solid " + (previewOffset === 0 ? "#7a8b6f"
                                     : previewOffset > 0 ? "#c89072"
                                     : "#7a9eaa"),
              borderRadius: 3,
              fontSize: 11,
              color: "#3a342c",
              lineHeight: 1.55,
            }}>
              <strong>{previewAnchorName}</strong> was scheduled to be at this stage on <strong>{fmtUK(previewAnchorScheduled)}</strong>.
              {previewOffset === 0
                ? <> The schedule is bang on — no change needed.</>
                : previewOffset > 0
                ? <> The schedule is <strong>{previewOffset} day{previewOffset === 1 ? "" : "s"} behind</strong> reality. Applying will slide everything forward by {previewOffset} day{previewOffset === 1 ? "" : "s"}.</>
                : <> The schedule is <strong>{Math.abs(previewOffset)} day{previewOffset === -1 ? "" : "s"} ahead</strong> of reality. Applying will slide everything back by {Math.abs(previewOffset)} day{previewOffset === -1 ? "" : "s"}.</>
              }
            </div>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 18, paddingTop: 14, borderTop: "1px solid #d9cfba" }}>
            <button
              style={{ ...styles.btnPrimary, flex: 1, justifyContent: "center" }}
              disabled={!benchJobId && !machiningJobId}
              onClick={() => onApply({ benchJobId, machiningJobId })}
            >
              ✓ Apply update
            </button>
            <button style={{ ...styles.btnGhost, flex: 1, justifyContent: "center", padding: "9px 14px" }} onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RemindersModal({ reminders, onDismissOne, onDismissAll, onClose }) {
  const fmtDate = (d) => d.toLocaleDateString("en-GB", {
    weekday: "short", day: "numeric", month: "short", year: "numeric"
  });
  const today = new Date();
  const daysDiff = (d) => {
    const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const other = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    return Math.round((t - other) / MS_DAY);
  };

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={{ ...styles.modal, width: 520, maxHeight: "80vh" }} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 14 }}>📋</span>
            Final Survey Reminders ({reminders.length})
          </span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={{ ...styles.modalBody, paddingTop: 8 }}>
          <div style={{ fontSize: 11, color: "#aaa", marginBottom: 14, lineHeight: 1.5 }}>
            Time to book final surveys for these jobs — install is 5 working weeks away.
          </div>

          {reminders.map((r, i) => {
            const overdue = daysDiff(r.surveyDate);
            return (
              <div key={i} style={styles.reminderRow}>
                <div style={{ flex: 1 }}>
                  <div style={styles.reminderJobName}>{r.jobName}</div>
                  <div style={styles.reminderDates}>
                    Survey due: <span style={{ color: overdue > 0 ? "#e89080" : "#d17d2a" }}>
                      {fmtDate(r.surveyDate)}
                      {overdue > 0 ? ` · ${overdue} day${overdue > 1 ? "s" : ""} overdue` : " · due today"}
                    </span>
                  </div>
                  <div style={styles.reminderDates}>
                    Install: {fmtDate(r.installDate)}
                  </div>
                </div>
                <button
                  style={styles.btnGhostSm}
                  onClick={() => onDismissOne(r.dismissKey)}
                  title="Dismiss this reminder"
                >
                  ✓ Done
                </button>
              </div>
            );
          })}

          <div style={{ display: "flex", gap: 8, marginTop: 16, paddingTop: 14, borderTop: "1px solid #2a2a2a" }}>
            <button style={{ ...styles.btnPrimary, flex: 1, justifyContent: "center" }} onClick={onDismissAll}>
              ✓ All booked
            </button>
            <button style={{ ...styles.btnGhost, flex: 1, justifyContent: "center", padding: "8px 14px" }} onClick={onClose}>
              Remind me later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Read-only comparison of the assumed cabinet-per-day rates against what the
// floor board's own bench taps actually show, once there's enough of them —
// the groundwork for the schedule eventually calibrating itself, without
// actually doing that calibration automatically yet. See computeRateReview.
function RateReviewModal({ floorActuals, jobs, onClose }) {
  const rows = useMemo(() => computeRateReview(floorActuals, jobs), [floorActuals, jobs]);
  const sampleDates = Object.keys(floorActuals || {}).sort();
  const hasAnyData = sampleDates.length > 0;

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={{ ...styles.modal, width: 560, maxHeight: "80vh" }} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <TrendingUp size={14} style={{ color: "#5a6e50" }} />
            Rate review
          </span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={{ ...styles.modalBody, paddingTop: 8 }}>
          <div style={{ fontSize: 11, color: "#7a6a55", marginBottom: 14, lineHeight: 1.5 }}>
            What the floor board's bench taps show each style actually running
            at, against what the schedule assumes. Read-only — nothing here
            changes the schedule. Only counts jobs that are entirely one
            style, since a mixed job's taps can't be split back out by style
            after the fact.
          </div>
          {!hasAnyData && (
            <div style={{ fontSize: 12, color: "#9b8f7e", fontStyle: "italic", padding: "8px 0" }}>
              No floor board history yet — this fills in once the board's been in use for a while.
            </div>
          )}
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ borderBottom: "1px solid #d9cfba" }}>
                <th style={{ textAlign: "left", padding: "6px 4px", color: "#7a6a55", fontWeight: 500 }}>Style</th>
                <th style={{ textAlign: "right", padding: "6px 4px", color: "#7a6a55", fontWeight: 500 }}>Assumed</th>
                <th style={{ textAlign: "right", padding: "6px 4px", color: "#7a6a55", fontWeight: 500 }}>Actual</th>
                <th style={{ textAlign: "right", padding: "6px 4px", color: "#7a6a55", fontWeight: 500 }}>Sample</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.style} style={{ borderBottom: "1px solid #e8dfca" }}>
                  <td style={{ padding: "8px 4px" }}>{r.label}</td>
                  <td style={{ padding: "8px 4px", textAlign: "right", color: "#7a6a55" }}>{r.assumedRate}/day</td>
                  <td style={{ padding: "8px 4px", textAlign: "right", fontWeight: r.actualRate !== null ? 600 : 400, color: r.actualRate !== null ? "#3a342c" : "#c3b9a4" }}>
                    {r.actualRate !== null ? `${r.actualRate}/day` : "—"}
                  </td>
                  <td style={{ padding: "8px 4px", textAlign: "right", color: "#9b8f7e", fontSize: 11 }}>
                    {r.sampleJobs > 0 ? `${r.sampleJobs} job${r.sampleJobs === 1 ? "" : "s"}, ${r.sampleDays}d` : "no data yet"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {hasAnyData && (
            <div style={{ fontSize: 11, color: "#9b8f7e", marginTop: 12, lineHeight: 1.5 }}>
              Based on {sampleDates.length} day{sampleDates.length === 1 ? "" : "s"} of floor board data, {fmtUK(parseISO(sampleDates[0]))}–{fmtUK(parseISO(sampleDates[sampleDates.length - 1]))}.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function warningColorFor(type) {
  switch (type) {
    case "installer":          return "#6b4f8a"; // purple — fitter swap (auto)
    case "installer_conflict": return "#8a6b3a"; // amber — overlap allowed, routine notice
    case "sibling":            return "#3a6b5a"; // green — pairing
    case "bunching":           return "#c44a3a"; // red — capacity issue
    case "target_stagger":     return "#c47a2a"; // orange — date moved
    case "target_unreachable": return "#c44a3a"; // red — hard miss
    case "install_nudged":     return "#c47a2a"; // orange — date auto-corrected
    case "install_early":      return "#c47a2a"; // orange — manual install sits before production ends
    case "slip":               return "#c44a3a";
    case "buffer_tight":       return "#c47a2a"; // orange — buffer compressed
    case "buffer_too_tight":   return "#8a6b3a"; // amber — overlap allowed, routine notice
    case "bench_gap":          return "#8a6b3a"; // amber — routine, bell only
    case "booth_run_mismatch": return "#8a6b3a"; // amber — routine, bell only
    case "load":
    case "install_load":       return "#8a6b3a"; // amber — info
    default:                   return "#555";
  }
}

function warningLabelFor(type) {
  switch (type) {
    case "installer":          return "FITTER";
    case "installer_conflict": return "FITTER";
    case "sibling":            return "PAIR";
    case "bunching":           return "BENCH";
    case "target_stagger":     return "DATE";
    case "target_unreachable": return "TARGET";
    case "install_nudged":     return "NUDGED";
    case "install_early":      return "EARLY";
    case "slip":               return "SLIP";
    case "buffer_tight":       return "BUFFER";
    case "buffer_too_tight":   return "BUFFER";
    case "bench_gap":          return "GAP";
    case "booth_run_mismatch": return "BOOTH";
    case "load":
    case "install_load":       return "LOAD";
    default:                   return "NOTE";
  }
}

function JobList({ jobs, editingJobId, setEditingJobId, updateJob, deleteJob }) {
  return (
    <div style={styles.jobList}>
      <div style={styles.jobListHeader}>JOBS</div>
      {jobs.length === 0 && (
        <div style={styles.empty}>No jobs yet. Click "New Job" to add one.</div>
      )}
      {jobs.map(job => (
        <JobRow
          key={job.id}
          job={job}
          isEditing={editingJobId === job.id}
          onSelect={() => setEditingJobId(editingJobId === job.id ? null : job.id)}
          onUpdate={(patch) => updateJob(job.id, patch)}
          onDelete={() => deleteJob(job.id)}
        />
      ))}
    </div>
  );
}

function JobRow({ job, isEditing, onSelect, onUpdate, onDelete }) {
  const installTask = job.tasks?.find(t => t.stage === "install");
  return (
    <div style={{ ...styles.jobRow, ...(isEditing ? styles.jobRowActive : {}) }}>
      <div style={styles.jobRowSummary} onClick={onSelect}>
        <div style={styles.jobName}>
          {job.name || <span style={{ opacity: 0.4 }}>Unnamed job</span>}
        </div>
        <div style={styles.jobMeta}>
          {totalCabinets(job)} cab · {job.benchDays || benchDaysForJob(job)}d bench
          {job.installer && ` · ${job.installer}`}
        </div>
        {installTask && (
          <div style={styles.jobInstallWeek}>
            {fmtWeekCommencing(installTask.start)}
          </div>
        )}
      </div>
      {isEditing && (
        <JobEditor job={job} onUpdate={onUpdate} onDelete={onDelete} />
      )}
    </div>
  );
}

// "Manually adjusted" panel shown under a stage's schedule fields when that
// stage has a date and/or duration override set (from a Gantt drag/resize).
// One "Reset to auto" button clears both fields for the stage. Shared across
// machining, bench, finishing and reassembly — install has its own two
// panels further down (differently styled, tied to the lock UI), so it
// isn't folded in here.
function OverridePanel({ stageLabel, job, onUpdate, dateField, daysField, usedField }) {
  const dateVal = job[dateField];
  const daysVal = job[daysField];
  const usedVal = usedField ? (job[usedField] || 0) : 0;
  if (!dateVal && !(daysVal && daysVal > 0)) return null;
  return (
    <div style={{
      marginTop: 6,
      padding: "6px 10px",
      background: "#fdfaf2",
      border: "1px dashed #c89072",
      borderRadius: 3,
      fontSize: 10,
      color: "#7a6a55",
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
    }}>
      <span>
        {stageLabel} manually adjusted
        {dateVal && ` · starts ${fmtUK(parseISO(dateVal))}${usedVal > 0 ? " (half day)" : ""}`}
        {daysVal > 0 && ` · ${daysVal} day${daysVal === 1 ? "" : "s"}`}
      </span>
      <button
        style={{ ...styles.btnGhost, padding: "3px 8px", fontSize: 10 }}
        onClick={() => onUpdate({ [dateField]: "", [daysField]: 0, ...(usedField ? { [usedField]: 0 } : {}) })}
      >
        Reset to auto
      </button>
    </div>
  );
}

// A native date input fires onChange per keystroke, so typing a year passes
// through values like 0002-03-01 — ignore anything that isn't a plausible date.
const validDateInput = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "") && v >= "2000-01-01" && v <= "2100-01-01";

// Shows `value` (the schedule's current date) until the user types; while they
// type, what they typed stays on screen (a half-typed date reads as "" and must
// not be overwritten), and only a complete plausible date is committed.
function DateField({ value, onCommit, onClear, style }) {
  const [draft, setDraft] = useState(null);
  return (
    <input
      type="date"
      style={style}
      value={draft !== null ? draft : value}
      onChange={e => { setDraft(e.target.value); if (validDateInput(e.target.value)) onCommit(e.target.value); }}
      onBlur={() => { if (draft === "" && onClear) onClear(); setDraft(null); }}
    />
  );
}

function JobEditor({ job, onUpdate, onDelete }) {
  // Where the schedule currently has a stage starting ("" if it has none).
  const stageStartISO = (stage) => {
    const t = job.tasks?.find(x => x.stage === stage);
    return t ? dayKey(t.start) : "";
  };
  return (
    <div style={styles.jobEditor}>
      <div style={styles.field}>
        <label style={styles.label}>Job name</label>
        <input
          style={styles.input}
          value={job.name}
          onChange={e => onUpdate({ name: e.target.value })}
          placeholder="e.g. Belchamber"
        />
      </div>

      <div style={styles.fieldGroup}>
        <div style={styles.fieldGroupLabel}>Cabinet mix</div>
        {Object.entries(CABINET_TYPES).map(([key, type]) => (
          <div key={key} style={styles.cabRow}>
            <span style={{ ...styles.cabSwatch, background: type.color }} />
            <span style={styles.cabLabel}>{type.label}</span>
            <span style={styles.cabRate}>{type.rate}/day</span>
            <input
              type="number"
              min="0"
              style={styles.numInput}
              value={job.cabinets[key] ?? 0}
              onChange={e => onUpdate({
                cabinets: { ...job.cabinets, [key]: parseInt(e.target.value) || 0 }
              })}
            />
          </div>
        ))}
      </div>

      <div style={styles.fieldGroup}>
        <div style={styles.fieldGroupLabel}>Colour</div>
        <div style={styles.row2}>
          <div style={styles.field}>
            <label style={styles.labelSm}>Name</label>
            <input
              style={styles.input}
              value={job.colour?.name || ""}
              onChange={e => onUpdate({ colour: { ...(job.colour || {}), name: e.target.value } })}
              placeholder="e.g. Mizzle"
            />
          </div>
          <div style={styles.field}>
            <label style={styles.labelSm}>Swatch</label>
            <input
              type="color"
              style={{ ...styles.input, padding: 2, height: 34 }}
              value={job.colour?.hex || "#c9a961"}
              onChange={e => onUpdate({ colour: { ...(job.colour || {}), hex: e.target.value } })}
            />
          </div>
        </div>
        <div style={styles.field}>
          <label style={styles.labelSm}>Booth run (optional — jobs sprayed together)</label>
          <input
            style={styles.input}
            value={job.boothRunId || ""}
            onChange={e => onUpdate({ boothRunId: e.target.value })}
            placeholder="e.g. same reference on both jobs to pair them"
          />
        </div>
      </div>

      <FeaturesEditor
        features={job.features || []}
        onUpdate={(features) => onUpdate({ features })}
      />

      <div style={styles.fieldGroup}>
        <div style={styles.fieldGroupLabel}>Schedule</div>
        <div style={styles.row2}>
          <div style={styles.field}>
            <label style={styles.labelSm}>Machining days</label>
            <input
              type="number" min="1"
              style={styles.input}
              value={job.machiningDays}
              onChange={e => onUpdate({ machiningDays: parseInt(e.target.value) || 1 })}
            />
          </div>
          <div style={styles.field}>
            <label style={styles.labelSm}>Install date (exact day)</label>
            {/* Shows the date the schedule is actually using (a dragged/pinned
                install wins over the target), and editing it sets BOTH, so a
                date typed here always lands on the schedule — before, it only
                changed the soft target, which a pinned install silently
                overrode, so for most jobs typing a date did nothing. */}
            <DateField
              style={styles.input}
              value={stageStartISO("install") || job.installOverride || job.targetInstallWeek || ""}
              onCommit={v => onUpdate(stageDatePatch("install", v))}
              onClear={() => onUpdate({ installOverride: "", targetInstallWeek: "" })}
            />
          </div>
        </div>
        {/* The dates the schedule is using right now, so a bar dragged on the
            Gantt shows here too; typing one pins that stage the same way a
            drag does. */}
        <div style={styles.row2}>
          {[["machining", "Machining starts"], ["bench", "Bench starts"], ["finishing", "Finishing starts"], ["reassembly", "Re-assembly starts"]].map(([stage, label]) => (
            <div style={styles.field} key={stage}>
              <label style={styles.labelSm}>{label}</label>
              <DateField
                style={styles.input}
                value={stageStartISO(stage)}
                onCommit={v => onUpdate(stageDatePatch(stage, v, 0))}
              />
            </div>
          ))}
        </div>
        <OverridePanel stageLabel="Machining" job={job} onUpdate={onUpdate} dateField="machiningOverride" daysField="machiningDaysOverride" />
        <OverridePanel stageLabel="Bench" job={job} onUpdate={onUpdate} dateField="benchOverride" daysField="benchDaysOverride" usedField="benchOverrideUsed" />
        <OverridePanel stageLabel="Finishing" job={job} onUpdate={onUpdate} dateField="finishingOverride" daysField="finishingDaysOverride" usedField="finishingOverrideUsed" />
        <OverridePanel stageLabel="Re-assembly" job={job} onUpdate={onUpdate} dateField="reassemblyOverride" daysField="reassemblyDaysOverride" usedField="reassemblyOverrideUsed" />
        <div style={styles.row2}>
          <div style={styles.field}>
            <label style={styles.labelSm}>Installer</label>
            <select
              style={{ ...styles.input, opacity: job.teamInstall ? 0.5 : 1 }}
              value={job.installer}
              disabled={job.teamInstall}
              onChange={e => onUpdate({ installer: e.target.value })}
            >
              <option value="auto">Auto-assign</option>
              {FITTERS.map(f => (
                <option key={f} value={f}>
                  {f}{FITTER_CONFIG[f].role === "lead" ? " (lead)"
                   : FITTER_CONFIG[f].role === "support" ? " (support)" : ""}
                </option>
              ))}
              {NON_FITTERS.map(f => <option key={f} value={f}>{f} (not a fitter)</option>)}
              {/* Chris has left: only shown on jobs he already did, so the record still reads correctly */}
              {job.installer === "Chris" && <option value="Chris" disabled>Chris (has left)</option>}
            </select>
          </div>
          <div style={styles.field}>
            <label style={styles.labelSm}>Secondary fitter (optional)</label>
            <select
              style={{ ...styles.input, opacity: job.teamInstall ? 0.5 : 1 }}
              value={job.secondaryInstaller || ""}
              disabled={job.teamInstall}
              onChange={e => onUpdate({ secondaryInstaller: e.target.value })}
            >
              <option value="">None — solo install</option>
              {FITTERS.filter(f => f !== job.installer).map(f => (
                <option key={f} value={f}>+ {f}</option>
              ))}
              {job.secondaryInstaller === "Chris" && <option value="Chris" disabled>+ Chris (has left)</option>}
            </select>
          </div>
        </div>
        <div style={styles.row2}>
          <div style={styles.field}>
            <label style={styles.labelSm}>Manual start (override)</label>
            <input
              type="date"
              style={styles.input}
              value={job.manualStart}
              onChange={e => onUpdate({ manualStart: e.target.value })}
            />
          </div>
          <div></div>
        </div>

        <div style={{
          marginTop: 8,
          padding: "8px 10px",
          background: job.teamInstall ? "#ecf0e2" : "#fdfaf2",
          border: "1px solid " + (job.teamInstall ? "#7a8b6f" : "#d9cfba"),
          borderRadius: 3,
          fontSize: 11,
          color: "#3a342c",
        }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={!!job.teamInstall}
              onChange={e => onUpdate({ teamInstall: e.target.checked })}
              style={{ cursor: "pointer" }}
            />
            <span style={{ flex: 1 }}>
              <strong>Team install</strong> — all fitters on site (for distant jobs)
            </span>
          </label>
          {job.teamInstall && (
            <div style={{ marginTop: 6, marginLeft: 24, fontSize: 10, color: "#7a6a55", lineHeight: 1.5 }}>
              All fitters ({FITTERS.join(", ")}) blocked out for this install.
              Set the install length manually using the drag handle on the bar.
            </div>
          )}
        </div>
      </div>

      {job.installOverride && (
        <div style={{
          marginBottom: 12,
          padding: "8px 10px",
          background: "#f5e7d4",
          border: "1px solid #c89072",
          borderRadius: 3,
          fontSize: 11,
          color: "#7a6a55",
          display: "flex",
          alignItems: "center",
          gap: 8,
        }}>
          <span style={{ flex: 1 }}>
            Install fixed to <strong style={{ color: "#3a342c" }}>{fmtUK(job.installOverride)}</strong>
          </span>
          <button
            style={styles.btnGhostSm}
            // If a different target date sits underneath, fall back to it;
            // if the target is just the same date (set from the box above),
            // clear both so Clear actually hands the install back to auto.
            onClick={() => onUpdate(
              job.targetInstallWeek && job.targetInstallWeek !== job.installOverride
                ? { installOverride: "" }
                : { installOverride: "", targetInstallWeek: "" }
            )}
          >
            Clear
          </button>
        </div>
      )}

      {job.installDaysOverride > 0 && (
        <div style={{
          marginBottom: 12,
          padding: "8px 10px",
          background: "#ecf0e2",
          border: "1px solid #a3b394",
          borderRadius: 3,
          fontSize: 11,
          color: "#5a6e50",
          display: "flex",
          alignItems: "center",
          gap: 8,
        }}>
          <span style={{ flex: 1 }}>
            Install length set to <strong style={{ color: "#3a342c" }}>{job.installDaysOverride} day{job.installDaysOverride === 1 ? "" : "s"}</strong> manually
          </span>
          <button
            style={styles.btnGhostSm}
            onClick={() => onUpdate({ installDaysOverride: 0 })}
          >
            Reset
          </button>
        </div>
      )}

      <div style={styles.field}>
        <label style={styles.labelSm}>Notes</label>
        <textarea
          style={{ ...styles.input, minHeight: 50, resize: "vertical", fontFamily: "inherit" }}
          value={job.notes}
          onChange={e => onUpdate({ notes: e.target.value })}
        />
      </div>

      <button style={styles.btnDanger} onClick={onDelete}>
        <Trash2 size={12} /> Delete job
      </button>
    </div>
  );
}

// ============================================================
// GANTT VIEW
// ============================================================

// Pure Gantt bar-positioning helpers, hoisted to module scope rather than
// defined as closures inside GanttView. A closure gets a fresh identity on
// every render; a module-level function never does — which is what lets
// GanttRow (below) be wrapped in React.memo and actually skip re-rendering
// rows untouched by a drag, instead of comparing "changed" function props on
// every one of them every frame.
const GANTT_WORKSHOP_STAGES = new Set(["machining", "bench", "finishing", "reassembly"]);

function ganttXFor(date, ganttStart, colWidth) {
  return diffDays(date, ganttStart) * colWidth;
}

// Position bars using fractional-day precision when available. `used` is a
// fraction of the FULL day (0 to that day's capacity), so it maps directly
// onto a proportional slice of the day's column width — a Friday bar simply
// never fills past ~0.44 of the column, reflecting its shorter capacity.
function ganttBarLeftFor(task, ganttStart, colWidth) {
  if (task.startSlot) {
    const dayOffset = diffDays(task.startSlot.date, ganttStart);
    return dayOffset * colWidth + (task.startSlot.used * colWidth);
  }
  return ganttXFor(task.start, ganttStart, colWidth);
}

function ganttBarWidthFor(task, ganttStart, colWidth) {
  if (task.startSlot && task.endSlot) {
    const left = ganttBarLeftFor(task, ganttStart, colWidth);
    const endDayOffset = diffDays(task.endSlot.date, ganttStart);
    const right = endDayOffset * colWidth + (task.endSlot.used * colWidth);
    return Math.max(right - left - 1, 6);
  }
  // Whole-day tasks: use start→end span
  return Math.max(diffDays(task.end, task.start) * colWidth - 1, 6);
}

// Split a task into one or more segments so bars don't cross weekends/holidays.
// Returns array of {left, width} pairs.
function ganttSegmentsFor(task, ganttStart, colWidth, holidays) {
  const segments = [];
  const fullLeft = ganttBarLeftFor(task, ganttStart, colWidth);
  const fullWidth = ganttBarWidthFor(task, ganttStart, colWidth);
  if (fullWidth <= 0) return segments;
  const fullRight = fullLeft + fullWidth;
  const isWorkshop = GANTT_WORKSHOP_STAGES.has(task.stage);

  // Walk each day in the task's span; emit segments broken by non-working days.
  // For workshop stages, also break/truncate at Friday afternoons (workshop closed).
  let segStart = null;
  const taskStartDate = task.startSlot ? task.startSlot.date : task.start;
  const taskEndDate = task.end;
  let cur = new Date(taskStartDate.getTime());
  while (cur < taskEndDate) {
    const isNonWorking = isWeekend(cur) || holidays.has(dayKey(cur));
    const isFriday = cur.getDay() === 5 && !isNonWorking;
    const dayIdx = diffDays(cur, ganttStart);
    const dayLeft = dayIdx * colWidth;

    if (isNonWorking) {
      // End any open segment just before this day
      if (segStart !== null) {
        segments.push({
          left: segStart,
          width: Math.max(Math.min(dayLeft, fullRight) - segStart - 1, 4),
        });
        segStart = null;
      }
    } else if (isFriday && isWorkshop) {
      // Workshop stages close Friday at 11am (0.44 of a day), not midday.
      if (segStart === null) {
        segStart = Math.max(dayLeft, fullLeft);
      }
      const segEnd = Math.min(dayLeft + colWidth * FRIDAY_DAY_FRACTION, fullRight);
      if (segEnd > segStart) {
        segments.push({
          left: segStart,
          width: Math.max(segEnd - segStart - 1, 4),
        });
      }
      segStart = null;
    } else {
      // Working day — either open a new segment or extend
      if (segStart === null) {
        segStart = Math.max(dayLeft, fullLeft);
      }
    }
    cur = addDays(cur, 1);
  }
  // Close final segment
  if (segStart !== null) {
    segments.push({
      left: segStart,
      width: Math.max(fullRight - segStart - 1, 4),
    });
  }
  return segments;
}

function GanttView({ jobs, startDate, holidays, fitterHolidays, onStageDrag, onStageResize, onStageReset, onToggleLock, onDeliveryDrag, onReorderJobs }) {
  const COL_WIDTH = 36;       // wider so day numbers are readable
  const ROW_HEIGHT = 64;

  // Drag state for install bar adjustment
  const [dragState, setDragState] = useState(null);
  // dragState: { jobId, originalLeft, originalDate, currentLeft, currentDate, width }

  // Resize state for install bar duration adjustment
  const [resizeState, setResizeState] = useState(null);
  // resizeState: { jobId, currentLeft, currentWidth, currentDays }

  // Drag state for delivery icon
  const [deliveryDragState, setDeliveryDragState] = useState(null);
  // deliveryDragState: { jobId, currentLeft, currentDate }

  // Drag state for reordering a job's manual production priority (dragging
  // its name up/down). Local to this component — only committed to real job
  // state (via onReorderJobs) on drop.
  const [reorderDrag, setReorderDrag] = useState(null);
  // reorderDrag: { jobId, dragIndex, offsetY, targetIndex }

  // Chart geometry (day columns, month/week groupings) depends only on the
  // jobs' dates and the workshop start date — memoized so a drag (which only
  // ever touches local dragState) doesn't reallocate any of it every frame.
  // That stability is what lets GanttRow's memoization below actually skip
  // re-rendering the rows not involved in the drag.
  const chart = useMemo(() => {
    const allDates = jobs.flatMap(j => (j.tasks || []).flatMap(t => [t.start, t.end]));
    if (allDates.length === 0) return null;
    const minDate = new Date(Math.min(...allDates.map(d => d.getTime()), startDate.getTime()));
    const maxDate = new Date(Math.max(...allDates.map(d => d.getTime())));
    // Round minDate down to Monday
    const dow = minDate.getDay();
    const offsetToMon = dow === 0 ? -6 : 1 - dow;
    const ganttStart = addDays(minDate, offsetToMon);
    // Pad end by a week and round up to a Sunday
    let ganttEnd = addDays(maxDate, 7);
    while (ganttEnd.getDay() !== 0) ganttEnd = addDays(ganttEnd, 1);
    const totalDays = diffDays(ganttEnd, ganttStart);

    // Build day columns
    const days = [];
    for (let i = 0; i < totalDays; i++) {
      days.push(addDays(ganttStart, i));
    }

    // Build month groupings
    const months = [];
    let curMonth = null;
    days.forEach((d, i) => {
      const m = d.toLocaleString("en-GB", { month: "long", year: "numeric" });
      if (m !== curMonth) {
        months.push({ label: m, startIdx: i, count: 0 });
        curMonth = m;
      }
      months[months.length - 1].count++;
    });

    // Build week groupings (Mon–Sun)
    const weeks = [];
    days.forEach((d, i) => {
      if (d.getDay() === 1 || i === 0) {
        weeks.push({
          label: "w/c " + d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
          startIdx: i,
          count: 0,
          date: d,
        });
      }
      weeks[weeks.length - 1].count++;
    });

    return { ganttStart, ganttEnd, totalDays, days, months, weeks };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs, startDate]);

  // Rows flow top-to-bottom in the order each job's earliest PRODUCTION
  // stage actually starts, so dragging a job's bench (etc.) earlier than
  // another job visibly moves it up the chart to match — an even flow down
  // the page instead of a fixed, drag-independent order. Deliberately only
  // machining/bench/finishing/reassembly count here, not every task type —
  // final_survey in particular is always exactly 25 working days before
  // install, nothing to do with when production actually starts, and
  // mixing it in used to make a job's row (and what a drag-computed
  // priorityRank number actually means) drift out of step with its own
  // bench. A manually-set priorityRank (dragged by its name, see
  // GanttRow's grip handle) sits on that same number line instead of
  // unconditionally beating every unranked job, so dragging a job down
  // among unranked ones actually delays it rather than just reordering it
  // against other ranked jobs.
  const PRODUCTION_STAGES = ["machining", "bench", "finishing", "reassembly"];
  const earliestStart = (job) => {
    const prod = (job.tasks || []).filter(t => PRODUCTION_STAGES.includes(t.stage));
    if (!prod.length) return Infinity;
    return Math.min(...prod.map(t => t.start.getTime()));
  };
  const orderedJobs = useMemo(() => {
    return [...jobs].sort((a, b) => {
      const aKey = a.priorityRank != null ? a.priorityRank : earliestStart(a);
      const bKey = b.priorityRank != null ? b.priorityRank : earliestStart(b);
      return aKey - bKey;
    });
  }, [jobs]);

  // Dragging a job's name up/down sets its manual production priority —
  // which job claims shared bench/machining/finishing capacity first — but
  // never touches install dates. Same rAF-throttled mousedown/mousemove/
  // mouseup-on-window pattern as the delivery-icon drag below.
  //
  // useCallback matters here, not just as tidiness: reorderDrag updates (via
  // setReorderDrag below) re-render GanttView on every rAF tick while a drag
  // is in progress, and every GanttRow is React.memo'd specifically so that
  // re-rendering doesn't cascade to all of them. Without this, a plain inline
  // function would get a new identity every tick, defeating that memo for
  // every row — fine with a handful of jobs, visibly janky with dozens.
  const startRowDrag = useCallback((e, job, index) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    let rafId = null;
    let pending = null;
    const flush = () => { rafId = null; if (pending) setReorderDrag(pending); };
    const onMove = (ev) => {
      const dy = ev.clientY - startY;
      const rawTarget = index + Math.round(dy / ROW_HEIGHT);
      const targetIndex = Math.max(0, Math.min(orderedJobs.length - 1, rawTarget));
      pending = { jobId: job.id, dragIndex: index, offsetY: dy, targetIndex };
      if (rafId === null) rafId = requestAnimationFrame(flush);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (rafId !== null) cancelAnimationFrame(rafId);
      const finalTarget = pending ? pending.targetIndex : index;
      setReorderDrag(null);
      if (finalTarget !== index && onReorderJobs) {
        // Only the dragged job's own priorityRank is ever touched — never
        // the whole list's. Its new rank nestles its bench dates exactly
        // between whatever's now immediately above/below it, using each
        // neighbor's own bench timing (priorityRank if it has one,
        // earliestStart if not) — the same number line the rows are
        // visually ordered by, so it lands where it looks like it should.
        // scheduleSingleJob's auto-bench branch anchors a ranked job's
        // search to this same rank value (not settings.startDate), which
        // is what actually makes it settle next to these two neighbors
        // instead of grabbing the first free gap anywhere in the year.
        // Half a day's worth of milliseconds is the fallback nudge when
        // there's only one neighbor to go on.
        const HALF_DAY_MS = 12 * 60 * 60 * 1000;
        const keyOf = (j) => j.priorityRank != null ? j.priorityRank : earliestStart(j);
        const withoutDragged = orderedJobs.filter((_, idx) => idx !== index);
        // finalTarget is an index into orderedJobs (which still includes the
        // dragged row); withoutDragged has that row removed, so every index
        // from the dragged row's old position onward is shifted back by one.
        // Dragging DOWN (index < finalTarget) needs that correction or the
        // neighbor picked as "below" is one row too far — visually landing
        // one customer further than the drop-line indicator showed, i.e.
        // skipping whichever job sat right at the boundary. Dragging UP
        // needs no adjustment: removing a row from AFTER the target doesn't
        // shift anything before it.
        const adjustedTarget = index < finalTarget ? finalTarget - 1 : finalTarget;
        const above = withoutDragged[adjustedTarget - 1];
        const below = withoutDragged[adjustedTarget];
        let newRank;
        if (above && below) newRank = (keyOf(above) + keyOf(below)) / 2;
        else if (above) newRank = keyOf(above) + HALF_DAY_MS;
        else if (below) newRank = keyOf(below) - HALF_DAY_MS;
        else newRank = Date.now();
        onReorderJobs(job.id, newRank);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [orderedJobs, onReorderJobs, ROW_HEIGHT]);

  if (!chart) {
    return (
      <div style={styles.gantt}>
        <div style={styles.empty}>Add jobs to see the schedule.</div>
      </div>
    );
  }
  const { ganttStart, totalDays, days, months, weeks } = chart;

  const today = dayKey(new Date());

  return (
    <div style={styles.gantt}>
      <div style={styles.ganttScroll}>
        <div style={{ minWidth: totalDays * COL_WIDTH, position: "relative" }}>

          {/* Month header */}
          <div style={styles.ganttMonths}>
            {months.map((m, i) => (
              <div
                key={i}
                style={{
                  ...styles.ganttMonth,
                  left: m.startIdx * COL_WIDTH,
                  width: m.count * COL_WIDTH,
                }}
              >
                {m.label}
              </div>
            ))}
          </div>

          {/* Week-commencing banner */}
          <div style={styles.ganttWeeks}>
            {weeks.map((w, i) => (
              <div
                key={i}
                style={{
                  ...styles.ganttWeek,
                  left: w.startIdx * COL_WIDTH,
                  width: w.count * COL_WIDTH,
                }}
              >
                {w.label}
              </div>
            ))}
          </div>

          {/* Day header */}
          <div style={styles.ganttDays}>
            {days.map((d, i) => {
              const isWk = isWeekend(d);
              const isHol = holidays.has(dayKey(d));
              const isToday = dayKey(d) === today;
              const isWeekStart = d.getDay() === 1;
              return (
                <div
                  key={i}
                  style={{
                    ...styles.ganttDay,
                    width: COL_WIDTH,
                    background: isToday ? "#ecf0e2" : isHol ? "#f5e3dc" : isWk ? "#ede4cf" : "#faf6ec",
                    color: isToday ? "#5a6e50" : isHol ? "#a5614f" : isWk ? "#b8ad97" : "#7a6a55",
                    borderLeft: isWeekStart ? "2px solid #d9cfba" : "1px solid #e3dac4",
                  }}
                >
                  <div style={styles.ganttDayDow}>
                    {d.toLocaleString("en-GB", { weekday: "short" })}
                  </div>
                  <div style={styles.ganttDayNum}>{d.getDate()}</div>
                </div>
              );
            })}
          </div>

          {/* Fitter holiday strips — one per holiday, coloured by fitter */}
          {fitterHolidays && fitterHolidays.length > 0 && (
            <div style={{
              position: "relative",
              borderBottom: "1px solid #d9cfba",
              background: "#fdfaf2",
              padding: "4px 0",
            }}>
              {fitterHolidays.map((h, hi) => {
                const start = parseISO(h.start);
                const end = parseISO(h.end);
                // Clip to visible Gantt range
                if (end < ganttStart || start > addDays(ganttStart, days.length)) return null;
                const dispStart = start < ganttStart ? ganttStart : start;
                const dispEnd = addDays(end, 1); // inclusive end
                const left = diffDays(dispStart, ganttStart) * COL_WIDTH;
                const width = diffDays(dispEnd, dispStart) * COL_WIDTH - 1;
                const color = FITTER_CONFIG[h.fitter]?.color || "#888";
                return (
                  <div
                    key={h.id}
                    style={{
                      position: "relative",
                      height: 16,
                      marginBottom: hi < fitterHolidays.length - 1 ? 2 : 0,
                    }}
                  >
                    <div
                      style={{
                        position: "absolute",
                        left,
                        width: Math.max(width, 8),
                        top: 0,
                        height: 16,
                        background: color,
                        opacity: 0.85,
                        borderRadius: 2,
                        display: "flex",
                        alignItems: "center",
                        paddingLeft: 6,
                        fontSize: 10,
                        color: "#faf6ec",
                        fontWeight: 500,
                        letterSpacing: "0.04em",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        boxShadow: "0 1px 2px rgba(58,52,44,0.15)",
                      }}
                      title={`${h.fitter} on holiday ${fmtUK(h.start)}–${fmtUK(h.end)}${h.note ? ` · ${h.note}` : ""}`}
                    >
                      {h.fitter} off{h.note ? ` · ${h.note}` : ""}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Job rows */}
          <div style={{ position: "relative", marginTop: 4 }}>
            {orderedJobs.map((job, i) => (
              <GanttRow
                key={job.id}
                job={job}
                i={i}
                days={days}
                holidays={holidays}
                ganttStart={ganttStart}
                COL_WIDTH={COL_WIDTH}
                ROW_HEIGHT={ROW_HEIGHT}
                today={today}
                dragState={dragState && dragState.jobId === job.id ? dragState : null}
                resizeState={resizeState && resizeState.jobId === job.id ? resizeState : null}
                deliveryDragState={deliveryDragState && deliveryDragState.jobId === job.id ? deliveryDragState : null}
                setDragState={setDragState}
                setResizeState={setResizeState}
                setDeliveryDragState={setDeliveryDragState}
                onStageDrag={onStageDrag}
                onStageResize={onStageResize}
                onStageReset={onStageReset}
                onToggleLock={onToggleLock}
                onDeliveryDrag={onDeliveryDrag}
                isReordering={!!(reorderDrag && reorderDrag.jobId === job.id)}
                reorderOffsetY={reorderDrag && reorderDrag.jobId === job.id ? reorderDrag.offsetY : 0}
                onRowDragStart={onReorderJobs ? startRowDrag : null}
              />
            ))}
            {reorderDrag && (
              <div
                style={{
                  position: "absolute", left: 0, right: 0,
                  top: reorderDrag.targetIndex * ROW_HEIGHT - 1,
                  height: 2, background: "#7a8b6f", zIndex: 5, pointerEvents: "none",
                }}
              />
            )}
          </div>
        </div>
      </div>

      {/* Legend */}
      <div style={styles.legend}>
        {Object.entries(STAGE_LABELS).filter(([k]) => k !== "install").map(([key, label]) => (
          <div key={key} style={styles.legendItem}>
            <span style={{ ...styles.legendSwatch, background: STAGE_COLORS[key] }} />
            <span>{label}</span>
          </div>
        ))}
        <div style={styles.legendDivider} />
        <div style={styles.legendItem}>
          <span style={{ ...styles.legendSwatch, background: FITTER_CONFIG.Steve.color }} />
          <span>Steve (install)</span>
        </div>
        <div style={styles.legendItem}>
          <span style={{ ...styles.legendSwatch, background: FITTER_CONFIG.Thompson.color }} />
          <span>Thompson (install)</span>
        </div>
        <div style={styles.legendItem}>
          <span style={{ ...styles.legendSwatch, background: FITTER_CONFIG.Luke.color }} />
          <span>Luke (install)</span>
        </div>
      </div>
    </div>
  );
}

// One Gantt row. Wrapped in React.memo so a drag — which only ever changes
// dragState/resizeState/deliveryDragState for the ONE row being dragged —
// doesn't force every other row to recompute and re-diff its day-grid and
// task bars on every frame. The parent passes null for these three props on
// every row except the one actually being dragged, so memo's shallow prop
// comparison skips re-rendering the rest.
const GanttRow = React.memo(function GanttRow({
  job, i, days, holidays, ganttStart, COL_WIDTH, ROW_HEIGHT, today,
  dragState, resizeState, deliveryDragState,
  setDragState, setResizeState, setDeliveryDragState,
  onStageDrag, onStageResize, onStageReset, onToggleLock, onDeliveryDrag,
  isReordering, reorderOffsetY, onRowDragStart,
}) {
  return (
    <div
      style={{
        ...styles.ganttRow,
        height: ROW_HEIGHT,
        background: i % 2 ? "#fdfaf2" : "#f5f0e6",
      }}
    >
      {/* Day grid lines (weekend + week-start emphasis) */}
      {days.map((d, di) => {
        const isWk = isWeekend(d);
        const isHol = holidays.has(dayKey(d));
        const isToday = dayKey(d) === today;
        const isWeekStart = d.getDay() === 1;
        const isFriday = d.getDay() === 5 && !isHol;
        return (
          <React.Fragment key={di}>
            <div
              style={{
                position: "absolute",
                left: di * COL_WIDTH,
                width: COL_WIDTH,
                top: 0, bottom: 0,
                background: isToday ? "rgba(122,139,111,0.10)"
                          : isHol ? "rgba(165,97,79,0.10)"
                          : isWk ? "rgba(58,52,44,0.05)"
                          : "transparent",
                borderLeft: isWeekStart ? "1px solid #d9cfba" : "1px solid rgba(217,207,186,0.4)",
              }}
            />
            {/* Friday PM is non-working — hatched overlay on right half */}
            {isFriday && (
              <div
                style={{
                  position: "absolute",
                  left: di * COL_WIDTH + COL_WIDTH / 2,
                  width: COL_WIDTH / 2,
                  top: 0, bottom: 0,
                  backgroundImage: "repeating-linear-gradient(135deg, transparent 0 4px, rgba(58,52,44,0.10) 4px 5px)",
                  background: "rgba(58,52,44,0.05)",
                  backgroundBlendMode: "multiply",
                  pointerEvents: "none",
                }}
                title="Friday afternoon — workshop closed"
              />
            )}
          </React.Fragment>
        );
      })}
      {/* Task bars — split into segments so they don't cross weekends */}
      {(job.tasks || []).flatMap((t, ti) => {
        const isHalfDay = t.startSlot && t.days && (t.days % 1 !== 0);
        const isInstall = t.stage === "install";
        const isTeamInstall = isInstall && t.installer === "Team";
        const hasSecondary = isInstall && !isTeamInstall && t.secondaryInstaller && FITTER_CONFIG[t.secondaryInstaller];
        const isDraggingThis = dragState && dragState.jobId === job.id && dragState.stage === t.stage;
        const isResizingThis = resizeState && resizeState.jobId === job.id && resizeState.stage === t.stage;
        const tooltip = `${STAGE_LABELS[t.stage]}: ${dayKey(t.start)}${t.days ? ` · ${t.days}d` : ""}${t.installer ? ` · ${t.installer === "Team" ? FITTERS.join(" + ") : t.installer}${hasSecondary ? " + " + t.secondaryInstaller : ""}` : ""}${t.siblingOf ? ` · parallel w/ ${t.siblingOf}` : ""}${isInstall ? " · drag to move, drag right edge to resize" : ""}`;
        // Install bars coloured by fitter
        let barColor;
        let barBackground;
        if (isTeamInstall) {
          // Diagonal stripes of both fitter colours
          const sc = FITTER_CONFIG.Steve.color;
          const tc = FITTER_CONFIG.Thompson.color;
          barBackground = `repeating-linear-gradient(135deg, ${sc} 0 8px, ${tc} 8px 16px)`;
          barColor = sc; // fallback for drag ghost
        } else if (hasSecondary) {
          // Two-fitter install: split bar — primary on top 65%, secondary stripe on bottom 35%
          const primary = FITTER_CONFIG[t.installer].color;
          const secondary = FITTER_CONFIG[t.secondaryInstaller].color;
          barBackground = `linear-gradient(to bottom, ${primary} 0 65%, ${secondary} 65% 100%)`;
          barColor = primary;
        } else if (isInstall && t.installer && FITTER_CONFIG[t.installer]) {
          barColor = FITTER_CONFIG[t.installer].color;
          barBackground = barColor;
        } else {
          barColor = STAGE_COLORS[t.stage];
          barBackground = barColor;
        }
        const segs = ganttSegmentsFor(t, ganttStart, COL_WIDTH, holidays);

        // For install bars when being dragged, render a single ghost bar at the drag position
        if (isDraggingThis && dragState.currentLeft !== null) {
          const dragWidth = dragState.width;
          return [(
            <div
              key={`${ti}-drag`}
              style={{
                position: "absolute",
                left: dragState.currentLeft,
                width: dragWidth,
                top: getStageRowOffset(t.stage) - 1,
                height: 11,
                background: barColor,
                borderRadius: 3,
                boxShadow: "0 4px 12px rgba(58,52,44,0.35)",
                opacity: 0.92,
                outline: "2px solid #faf6ec",
                cursor: "grabbing",
                pointerEvents: "none",
              }}
              title={tooltip}
            />
          )];
        }

        // For install bars being resized, render a ghost bar with new width
        if (isResizingThis && resizeState.currentWidth !== null) {
          const resizeLeft = ganttBarLeftFor(t, ganttStart, COL_WIDTH);
          return [(
            <div
              key={`${ti}-resize`}
              style={{
                position: "absolute",
                left: resizeLeft,
                width: resizeState.currentWidth,
                top: getStageRowOffset(t.stage) - 1,
                height: 11,
                background: barColor,
                borderRadius: 3,
                boxShadow: "0 4px 12px rgba(58,52,44,0.35)",
                opacity: 0.92,
                outline: "2px solid #faf6ec",
                cursor: "ew-resize",
                pointerEvents: "none",
              }}
              title={`${resizeState.currentDays} days`}
            >
              <div style={{
                position: "absolute",
                right: -4,
                top: -22,
                background: "#3a342c",
                color: "#faf6ec",
                padding: "2px 7px",
                fontSize: 10,
                borderRadius: 3,
                fontFamily: "'Cormorant Garamond', 'Georgia', serif",
                letterSpacing: "0.04em",
              }}>
                {resizeState.currentDays} days
              </div>
            </div>
          )];
        }

        const out = [];
        const isLocked = isInstall && !!job.locked;
        const stageCfg = DRAGGABLE_STAGES[t.stage];
        // Any draggable stage is interactive, except a locked install bar
        // (it stays pinned) and everything in read-only mode.
        const isDraggable = !IS_READONLY && !!stageCfg && !isLocked;
        const isResizable = isDraggable;
        segs.forEach((seg, si) => {
          const isLastSeg = si === segs.length - 1;
          out.push(
            <div
              key={`${ti}-${si}`}
              style={{
                position: "absolute",
                left: seg.left,
                width: seg.width,
                top: getStageRowOffset(t.stage),
                height: isInstall ? 11 : 9,
                background: barBackground,
                borderRadius: 2,
                boxShadow: isInstall
                  ? "0 1px 2px rgba(58,52,44,0.18)"
                  : "0 1px 0 rgba(58,52,44,0.12)",
                cursor: isDraggable ? "grab" : "default",
                outline: (t.isOverridden && !isLocked)
                  ? "1px dashed rgba(58,52,44,0.4)"
                  : "none",
              }}
              title={tooltip}
              onContextMenu={(isDraggable && t.isOverridden) ? (e) => {
                e.preventDefault();
                if (window.confirm(`Reset ${STAGE_LABELS[t.stage]} to auto-calculated position and duration?`)) {
                  onStageReset && onStageReset(job.id, t.stage);
                }
              } : undefined}
              onMouseDown={isDraggable ? (e) => {
                e.preventDefault();
                const startX = e.clientX;
                const barLeft = ganttBarLeftFor(t, ganttStart, COL_WIDTH);
                const barW = ganttBarWidthFor(t, ganttStart, COL_WIDTH);
                // Bench/finishing/reassembly run on the fractional-day model and
                // can start partway through a day (e.g. after lunch), so they snap
                // to half-day positions; machining/install have no such concept and
                // keep the original whole-day-only snap.
                const supportsHalfDay = !!stageCfg.usedField;
                let lastDate = null;
                let lastUsed = 0;
                // Coalesce mousemove updates to one setState per animation frame
                // instead of one per raw event — mousemove can fire far faster than
                // the display refreshes, and without this every extra event just
                // queues up more re-renders than can actually be shown, which is
                // what made dragging feel laggy.
                let rafId = null;
                let pendingState = null;
                const flush = () => {
                  rafId = null;
                  if (pendingState) setDragState(pendingState);
                };
                // Auto-scroll the Gantt horizontally when the drag nears either
                // edge of the visible scroll container. Without this, a target
                // date more than about one screenful away is unreachable — the
                // mouse simply runs out of room to travel before the bar gets
                // there, which reads as "it won't let me drop it where I want."
                // `scrollAdjust` tracks total px auto-scrolled since drag start
                // so the drag's own dx math (mouse-position-relative) still
                // lines up with the bar's true position once the container
                // itself has moved underneath the cursor.
                let scrollEl = e.target;
                while (scrollEl && !(
                  scrollEl.scrollWidth > scrollEl.clientWidth + 1 &&
                  /auto|scroll/.test(getComputedStyle(scrollEl).overflowX)
                )) {
                  scrollEl = scrollEl.parentElement;
                }
                let scrollAdjust = 0;
                let scrollDir = 0;
                let scrollTimer = null;
                let lastClientX = e.clientX;
                // Edge auto-scroll used to start instantly and run at a flat
                // 24px per 16ms (~40 days a second), so merely pausing near the
                // edge while aiming at a date carried the bar way past it. Now
                // it waits for the cursor to dwell, then eases in: slow at the
                // edge of the zone, faster only the deeper the cursor goes.
                const EDGE_ZONE = 60;
                const DWELL_MS = 350;
                const MIN_STEP = 2, MAX_STEP = 12;
                const stopAutoScroll = () => {
                  if (scrollTimer !== null) { clearInterval(scrollTimer); scrollTimer = null; }
                  scrollDir = 0;
                };
                const startAutoScroll = (dir) => {
                  if (scrollDir === dir) return;
                  stopAutoScroll();
                  scrollDir = dir;
                  if (dir === 0 || !scrollEl) return;
                  const enteredAt = Date.now();
                  scrollTimer = setInterval(() => {
                    if (Date.now() - enteredAt < DWELL_MS) return;
                    const rect = scrollEl.getBoundingClientRect();
                    const dist = dir < 0 ? lastClientX - rect.left : rect.right - lastClientX;
                    const depth = Math.max(0, Math.min(1, (EDGE_ZONE - dist) / EDGE_ZONE));
                    const step = Math.max(MIN_STEP, Math.round(MAX_STEP * depth * depth));
                    const before = scrollEl.scrollLeft;
                    scrollEl.scrollLeft += dir * step;
                    scrollAdjust += scrollEl.scrollLeft - before;
                    processMove(lastClientX);
                  }, 16);
                };
                // Weekends/bank holidays aren't valid start days. Snap to the
                // NEAREST working day (ties go forward) instead of always
                // forward — a Saturday drop used to jump two days to Monday
                // when Friday was one day away.
                const isOff = (d) => isWeekend(d) || holidays.has(dayKey(d));
                const nearestWorkingDay = (d) => {
                  for (let k = 0; k <= 14; k++) {
                    const fwd = addDays(d, k);
                    if (!isOff(fwd)) return fwd;
                    const back = addDays(d, -k);
                    if (!isOff(back)) return back;
                  }
                  return d;
                };
                const processMove = (clientX) => {
                  const dx = (clientX - startX) + scrollAdjust;
                  const newLeft = barLeft + dx;
                  if (supportsHalfDay) {
                    const snappedHalfIdx = Math.round(newLeft / (COL_WIDTH / 2));
                    const dayIdx = Math.floor(snappedHalfIdx / 2);
                    if (dayIdx < 0 || dayIdx >= days.length) return;
                    let snappedDate = days[dayIdx];
                    let usedFraction = (snappedHalfIdx - dayIdx * 2) * 0.5;
                    if (isOff(snappedDate)) {
                      snappedDate = nearestWorkingDay(snappedDate);
                      usedFraction = 0;
                    }
                    // A start at or past the end of a short day (Friday's
                    // afternoon) has no working time left in it and resolved
                    // to Monday. Keep it on the day the cursor is over.
                    if (usedFraction >= dayCapacity(snappedDate) - DAY_EPSILON) usedFraction = 0;
                    const snappedLeft = diffDays(snappedDate, ganttStart) * COL_WIDTH + usedFraction * COL_WIDTH;
                    lastDate = dayKey(snappedDate);
                    lastUsed = usedFraction;
                    pendingState = {
                      jobId: job.id,
                      currentLeft: snappedLeft,
                      currentDate: lastDate,
                      width: barW,
                      stage: t.stage,
                    };
                  } else {
                    const snappedDayIdx = Math.round(newLeft / COL_WIDTH);
                    if (snappedDayIdx < 0 || snappedDayIdx >= days.length) return;
                    let snappedDate = days[snappedDayIdx];
                    if (isOff(snappedDate)) snappedDate = nearestWorkingDay(snappedDate);
                    const snappedLeft = diffDays(snappedDate, ganttStart) * COL_WIDTH;
                    lastDate = dayKey(snappedDate);
                    lastUsed = 0;
                    pendingState = {
                      jobId: job.id,
                      currentLeft: snappedLeft,
                      currentDate: lastDate,
                      width: barW,
                      stage: t.stage,
                    };
                  }
                  if (rafId === null) rafId = requestAnimationFrame(flush);
                };
                const onMove = (ev) => {
                  lastClientX = ev.clientX;
                  if (scrollEl) {
                    const rect = scrollEl.getBoundingClientRect();
                    if (ev.clientX < rect.left + EDGE_ZONE) startAutoScroll(-1);
                    else if (ev.clientX > rect.right - EDGE_ZONE) startAutoScroll(1);
                    else startAutoScroll(0);
                  }
                  processMove(ev.clientX);
                };
                const onUp = () => {
                  window.removeEventListener("mousemove", onMove);
                  window.removeEventListener("mouseup", onUp);
                  if (rafId !== null) cancelAnimationFrame(rafId);
                  stopAutoScroll();
                  setDragState(null);
                  const startingUsed = t.startSlot?.used || 0;
                  const usedChanged = supportsHalfDay && Math.abs(lastUsed - startingUsed) > DAY_EPSILON;
                  if (lastDate && (lastDate !== dayKey(t.start) || usedChanged)) {
                    onStageDrag && onStageDrag(job.id, t.stage, lastDate, lastUsed);
                  }
                };
                window.addEventListener("mousemove", onMove);
                window.addEventListener("mouseup", onUp);
              } : undefined}
            />
          );

          // Padlock icon overlay on locked install bars
          if (isInstall && isLocked && isLastSeg) {
            out.push(
              <div
                key={`${ti}-${si}-lockicon`}
                style={{
                  position: "absolute",
                  left: seg.left + 4,
                  top: getStageRowOffset(t.stage) - 1,
                  fontSize: 9,
                  color: "#faf6ec",
                  pointerEvents: "none",
                  textShadow: "0 1px 1px rgba(58,52,44,0.5)",
                }}
              >🔒</div>
            );
          }

          // Team install icon overlay (only when not also locked, since lock takes the spot)
          if (isInstall && isTeamInstall && !isLocked && isLastSeg) {
            out.push(
              <div
                key={`${ti}-${si}-teamicon`}
                style={{
                  position: "absolute",
                  left: seg.left + 4,
                  top: getStageRowOffset(t.stage) - 1,
                  fontSize: 9,
                  color: "#faf6ec",
                  pointerEvents: "none",
                  textShadow: "0 1px 1px rgba(58,52,44,0.6)",
                  fontWeight: 700,
                  letterSpacing: "0.05em",
                }}
              >TEAM</div>
            );
          }

          // Resize handle on the last segment only, for any draggable stage
          if (isResizable && isLastSeg) {
            out.push(
              <div
                key={`${ti}-${si}-handle`}
                style={{
                  position: "absolute",
                  left: seg.left + seg.width - 5,
                  width: 8,
                  top: getStageRowOffset(t.stage) - 2,
                  height: 15,
                  background: "rgba(58,52,44,0.55)",
                  borderRadius: 2,
                  cursor: "ew-resize",
                  zIndex: 3,
                }}
                title={`Drag to resize · current: ${t.days} day${t.days === 1 ? "" : "s"}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const startX = e.clientX;
                  const startWidth = ganttBarWidthFor(t, ganttStart, COL_WIDTH);
                  const startDays = t.days;
                  // Same fractional-day stages that can drag to a half-day start
                  // can also resize in half-day steps; machining/install stay
                  // whole-day-only, matching their existing behaviour exactly.
                  const supportsHalfDay = !!stageCfg.usedField;
                  const step = supportsHalfDay ? 0.5 : 1;
                  const minDays = supportsHalfDay ? 0.5 : 1;
                  let lastDays = startDays;
                  let lastWidth = startWidth;
                  let rafId = null;
                  let pendingState = null;
                  const flush = () => {
                    rafId = null;
                    if (pendingState) setResizeState(pendingState);
                  };
                  const onMove = (ev) => {
                    const dx = ev.clientX - startX;
                    // Snap the resulting duration to the nearest half-day grid
                    // outright, rather than adding half-day deltas to startDays —
                    // startDays itself may already be an arbitrary value (a typed
                    // override, or finishing's flatExtra-adjusted nominal), so
                    // snapping the end result is what actually guarantees a clean
                    // half-day number instead of an odd one plus 0.5 forever.
                    const rawDays = startDays + dx / COL_WIDTH;
                    const snapped = Math.round(rawDays / step) * step;
                    const newDays = Math.round(Math.max(minDays, Math.min(15, snapped)) * 10) / 10;
                    lastDays = newDays;
                    lastWidth = newDays * COL_WIDTH - 1;
                    pendingState = {
                      jobId: job.id,
                      currentDays: newDays,
                      currentWidth: lastWidth,
                      stage: t.stage,
                    };
                    if (rafId === null) rafId = requestAnimationFrame(flush);
                  };
                  const onUp = () => {
                    window.removeEventListener("mousemove", onMove);
                    window.removeEventListener("mouseup", onUp);
                    if (rafId !== null) cancelAnimationFrame(rafId);
                    setResizeState(null);
                    if (lastDays !== startDays) {
                      onStageResize && onStageResize(job.id, t.stage, lastDays);
                    }
                  };
                  window.addEventListener("mousemove", onMove);
                  window.addEventListener("mouseup", onUp);
                }}
              />
            );
          }

          // Lock/unlock button just past the right edge of the install bar
          if (isInstall && isLastSeg) {
            out.push(
              <button
                key={`${ti}-${si}-lockbtn`}
                style={{
                  position: "absolute",
                  left: seg.left + seg.width + 6,
                  top: getStageRowOffset(t.stage) - 3,
                  width: 22,
                  height: 17,
                  padding: 0,
                  border: "1px solid " + (isLocked ? "#7a8b6f" : "#d9cfba"),
                  background: isLocked ? "#7a8b6f" : "#faf6ec",
                  color: isLocked ? "#faf6ec" : "#7a6a55",
                  borderRadius: 3,
                  fontSize: 10,
                  cursor: "pointer",
                  zIndex: 4,
                  fontFamily: "inherit",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  lineHeight: 1,
                }}
                title={isLocked
                  ? "Locked — click to unlock"
                  : "Lock this install (date, duration, fitter)"}
                disabled={IS_READONLY}
                onClick={(e) => {
                  e.stopPropagation();
                  if (IS_READONLY) return;
                  onToggleLock && onToggleLock(job.id, job);
                }}
              >
                {isLocked ? "🔓" : "🔒"}
              </button>
            );
          }
        });

        // Truck delivery icon (only for install tasks).
        // Positioned at the deliveryDate; draggable anywhere along the Gantt.
        if (isInstall && t.deliveryDate) {
          const isDraggingThisDel = deliveryDragState && deliveryDragState.jobId === job.id;
          const delDayIdx = diffDays(t.deliveryDate, ganttStart);
          const liveDelLeft = isDraggingThisDel
            ? deliveryDragState.currentLeft
            : delDayIdx * COL_WIDTH;
          const delDate = isDraggingThisDel
            ? parseISO(deliveryDragState.currentDate)
            : t.deliveryDate;
          const delTooltip = `Delivery: ${delDate.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} · drag to reschedule`;
          out.push(
            <div
              key={`${ti}-truck`}
              title={delTooltip}
              style={{
                position: "absolute",
                left: liveDelLeft + 4,
                top: getStageRowOffset(t.stage) - 9,
                width: 22,
                height: 22,
                borderRadius: "50%",
                background: "#3a342c",
                color: "#faf6ec",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: IS_READONLY ? "default" : "grab",
                zIndex: 6,
                boxShadow: "0 1px 3px rgba(58,52,44,0.4)",
                border: "1.5px solid #faf6ec",
                opacity: isDraggingThisDel ? 0.85 : 1,
              }}
              onMouseDown={IS_READONLY ? undefined : (e) => {
                e.preventDefault();
                e.stopPropagation();
                const startX = e.clientX;
                const startLeft = delDayIdx * COL_WIDTH;
                let lastDate = null;
                let rafId = null;
                let pendingState = null;
                const flush = () => {
                  rafId = null;
                  if (pendingState) setDeliveryDragState(pendingState);
                };
                const onMove = (ev) => {
                  const dx = ev.clientX - startX;
                  const newLeft = startLeft + dx;
                  const snappedDayIdx = Math.round(newLeft / COL_WIDTH);
                  if (snappedDayIdx < 0 || snappedDayIdx >= days.length) return;
                  let snappedDate = days[snappedDayIdx];
                  // Snap weekend/holiday days to next working day
                  while (isWeekend(snappedDate) || holidays.has(dayKey(snappedDate))) {
                    snappedDate = addDays(snappedDate, 1);
                    if (diffDays(snappedDate, ganttStart) >= days.length) break;
                  }
                  const snappedLeft = diffDays(snappedDate, ganttStart) * COL_WIDTH;
                  lastDate = dayKey(snappedDate);
                  pendingState = {
                    jobId: job.id,
                    currentLeft: snappedLeft,
                    currentDate: lastDate,
                  };
                  if (rafId === null) rafId = requestAnimationFrame(flush);
                };
                const onUp = () => {
                  window.removeEventListener("mousemove", onMove);
                  window.removeEventListener("mouseup", onUp);
                  if (rafId !== null) cancelAnimationFrame(rafId);
                  setDeliveryDragState(null);
                  if (lastDate && lastDate !== dayKey(t.deliveryDate)) {
                    onDeliveryDrag && onDeliveryDrag(job.id, lastDate);
                  }
                };
                window.addEventListener("mousemove", onMove);
                window.addEventListener("mouseup", onUp);
              }}
            >
              <Truck size={12} strokeWidth={2.2} />
            </div>
          );
        }

        return out;
      })}
      {/* Job label overlay */}
      <div
        style={{
          ...styles.ganttJobLabel,
          display: "flex",
          alignItems: "center",
          gap: 3,
          ...(isReordering ? {
            transform: `translateY(${reorderOffsetY}px)`,
            zIndex: 6,
            boxShadow: "0 3px 8px rgba(58,52,44,0.25)",
          } : {}),
        }}
      >
        {!IS_READONLY && onRowDragStart && (
          <span
            style={{ pointerEvents: "auto", cursor: "grab", display: "flex", color: "#9b8f7e" }}
            onMouseDown={(e) => onRowDragStart(e, job, i)}
            title="Drag to reorder production priority"
          >
            <GripVertical size={12} strokeWidth={2} />
          </span>
        )}
        {job.name || "—"}
      </div>
    </div>
  );
});

// Stack stages vertically within a row so they don't overlap visually.
// Each stage gets its own lane; later stages sit lower in the row.
function getStageRowOffset(stage) {
  const order = {
    buffer:          2,
    machining:       8,
    bench:           14,
    finishing:       20,
    reassembly:      26,
    install:         32,
    template:        38,
    worktop_install: 38,
    final_survey:    38,
  };
  return order[stage] || 8;
}

// ============================================================
// SETTINGS MODAL
// ============================================================

// ============================================================
// FEATURES EDITOR (complexity dropdown)
// ============================================================

function FeaturesEditor({ features, onUpdate }) {
  const [adding, setAdding] = useState(false);
  const [selectedKey, setSelectedKey] = useState("stained_internals");

  const addFeature = () => {
    const def = COMPLEXITY_FEATURES[selectedKey];
    const newFeature = {
      id: "f_" + Math.random().toString(36).slice(2, 8),
      key: selectedKey,
      count: def.type === "perCab" ? 1 : 0,
      customDays: def.type === "custom" ? 1 : 0,
      customLabel: "",
    };
    onUpdate([...features, newFeature]);
    setAdding(false);
  };

  const removeFeature = (id) => {
    onUpdate(features.filter(f => f.id !== id));
  };

  const updateFeature = (id, patch) => {
    onUpdate(features.map(f => f.id === id ? { ...f, ...patch } : f));
  };

  const impact = featureImpact(features);

  return (
    <div style={styles.fieldGroup}>
      <div style={styles.fieldGroupLabel}>
        Complexity & extras
        {features.length > 0 && (
          <span style={styles.impactSummary}>
            +{impact.perCabExtra.toFixed(1)}d bench/finish
            {impact.flatExtra > 0 ? ` · +${impact.flatExtra}d flat` : ""}
            {impact.holdExtra > 0 ? ` · +${impact.holdExtra}d hold` : ""}
            {impact.templateExtra > 0 ? ` · +${impact.templateExtra}d template` : ""}
          </span>
        )}
      </div>

      {features.map(f => {
        const def = COMPLEXITY_FEATURES[f.key];
        if (!def) return null;
        return (
          <div key={f.id} style={styles.featureRow}>
            <div style={styles.featureLabel}>
              {def.label}
            </div>
            {def.type === "perCab" && (
              <>
                <input
                  type="number" min="0"
                  style={styles.numInput}
                  value={f.count}
                  onChange={e => updateFeature(f.id, { count: parseInt(e.target.value) || 0 })}
                />
                <span style={styles.featureUnit}>cabs · +{def.days}d ea</span>
              </>
            )}
            {def.type === "flat" && (
              <span style={styles.featureUnit}>+{def.days} days</span>
            )}
            {def.type === "hold" && (
              <span style={styles.featureUnit}>+{def.days} hold days</span>
            )}
            {def.type === "templateExtra" && (
              <span style={styles.featureUnit}>+{def.days}d template gap</span>
            )}
            {def.type === "custom" && (
              <>
                <input
                  type="number" min="0" step="0.5"
                  style={styles.numInput}
                  value={f.customDays}
                  onChange={e => updateFeature(f.id, { customDays: parseFloat(e.target.value) || 0 })}
                />
                <span style={styles.featureUnit}>days</span>
              </>
            )}
            <button style={styles.iconBtn} onClick={() => removeFeature(f.id)}>
              <X size={11} />
            </button>
          </div>
        );
      })}

      {adding ? (
        <div style={styles.featureAddRow}>
          <select
            style={{ ...styles.input, flex: 1 }}
            value={selectedKey}
            onChange={e => setSelectedKey(e.target.value)}
          >
            {Object.entries(COMPLEXITY_FEATURES).map(([key, def]) => (
              <option key={key} value={key}>{def.label}</option>
            ))}
          </select>
          <button style={styles.btnPrimarySm} onClick={addFeature}>Add</button>
          <button style={styles.btnGhostSm} onClick={() => setAdding(false)}>×</button>
        </div>
      ) : (
        <button style={styles.btnGhostFull} onClick={() => setAdding(true)}>
          <Plus size={11} /> Add feature
        </button>
      )}
    </div>
  );
}

// ============================================================
// WHAT-IF MODAL (slot finder for potential jobs)
// ============================================================

function WhatIfModal({ existingJobs, holidays, settings, onClose, onConvertToJob }) {
  const [hypoJob, setHypoJob] = useState(() => ({
    ...newJob(),
    name: "Potential job",
  }));

  const result = useMemo(() => {
    if (totalCabinets(hypoJob) === 0) return null;
    return findBestSlot(hypoJob, existingJobs, holidays, settings);
  }, [hypoJob, existingJobs, holidays, settings]);

  const update = (patch) => setHypoJob({ ...hypoJob, ...patch });

  const fmtDate = (d) => d.toLocaleDateString("en-GB", {
    weekday: "short", day: "numeric", month: "short", year: "numeric"
  });

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={{ ...styles.modal, width: 720, maxHeight: "90vh" }} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span>Quote a potential job</span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={styles.modalBody}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>

            {/* LEFT: input */}
            <div>
              <div style={styles.field}>
                <label style={styles.label}>Customer / job reference</label>
                <input
                  style={styles.input}
                  value={hypoJob.name}
                  onChange={e => update({ name: e.target.value })}
                  placeholder="e.g. Smith enquiry"
                />
              </div>

              <div style={styles.fieldGroup}>
                <div style={styles.fieldGroupLabel}>Cabinet mix</div>
                {Object.entries(CABINET_TYPES).map(([key, type]) => (
                  <div key={key} style={styles.cabRow}>
                    <span style={{ ...styles.cabSwatch, background: type.color }} />
                    <span style={styles.cabLabel}>{type.label}</span>
                    <span style={styles.cabRate}>{type.rate}/day</span>
                    <input
                      type="number" min="0"
                      style={styles.numInput}
                      value={hypoJob.cabinets[key] ?? 0}
                      onChange={e => update({
                        cabinets: { ...hypoJob.cabinets, [key]: parseInt(e.target.value) || 0 }
                      })}
                    />
                  </div>
                ))}
                <div style={{ fontSize: 10, color: "#888", marginTop: 8, letterSpacing: "0.05em" }}>
                  Total: {totalCabinets(hypoJob)} cabinets
                  {totalCabinets(hypoJob) > 0 && ` · ${benchDaysForJob(hypoJob)} bench days`}
                </div>
              </div>

              <FeaturesEditor
                features={hypoJob.features || []}
                onUpdate={(features) => update({ features })}
              />

              <div style={styles.field}>
                <label style={styles.labelSm}>Customer's preferred install date (optional)</label>
                <input
                  type="date"
                  style={styles.input}
                  value={hypoJob.targetInstallWeek}
                  onChange={e => update({ targetInstallWeek: e.target.value })}
                />
              </div>
            </div>

            {/* RIGHT: results */}
            <div style={styles.whatIfResults}>
              <div style={styles.fieldGroupLabel}>Best available slots</div>

              {!result && (
                <div style={styles.empty}>
                  Enter cabinet numbers to see available slots.
                </div>
              )}

              {result && (
                <>
                  <div style={styles.slotCard}>
                    <div style={styles.slotCardHeader}>
                      <span style={styles.slotCardTag}>EARLIEST</span>
                      <span style={styles.slotCardFitter}>{result.bestFitter.installer}</span>
                    </div>
                    <div style={styles.slotCardDate}>
                      {fmtWeekCommencing(result.bestFitter.installStart)}
                    </div>
                    <div style={styles.slotCardSubdate}>
                      Install starts {fmtDate(result.bestFitter.installStart)}
                    </div>
                    {result.bestFitter.warnings.length > 0 && (
                      <div style={styles.slotWarnings}>
                        {result.bestFitter.warnings.map((w, i) => (
                          <div key={i}>⚠ {w.message}</div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Fitter comparison */}
                  <div style={{ marginTop: 14 }}>
                    <div style={styles.fieldGroupLabel}>Earliest by fitter</div>
                    {(() => {
                      const primaryOptions = result.fitterOptions.filter(o => !o.isSupport);
                      const sorted = [...primaryOptions].sort((a, b) => a.installStart - b.installStart);
                      const allSame = sorted.every(o =>
                        dayKey(o.installStart) === dayKey(sorted[0].installStart)
                      );
                      return (
                        <>
                          {sorted.map(opt => (
                            <div key={opt.fitter} style={styles.fitterRow}>
                              <span style={{
                                ...styles.fitterSwatch,
                                background: FITTER_CONFIG[opt.fitter].color,
                              }} />
                              <span style={styles.fitterName}>{opt.fitter}</span>
                              <span style={styles.fitterDate}>{fmtWeekCommencing(opt.installStart)}</span>
                              {opt.finishingPushed && (
                                <span style={styles.fitterFlag} title="Causes finishing bunching">⚠</span>
                              )}
                            </div>
                          ))}
                          {allSame && (
                            <div style={{ fontSize: 9, color: "#888", marginTop: 6, fontStyle: "italic" }}>
                              Both fitters available — production timeline is the bottleneck.
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>

                  {/* Target hit/miss */}
                  {hypoJob.targetInstallWeek && (
                    <div style={{ marginTop: 14 }}>
                      <div style={styles.fieldGroupLabel}>Target check</div>
                      {result.targetOption ? (
                        <div style={styles.targetHit}>
                          ✓ Can hit target with {result.targetOption.installer}
                          <div style={styles.slotCardSubdate}>
                            {fmtWeekCommencing(result.targetOption.installStart)}
                          </div>
                        </div>
                      ) : (
                        <div style={styles.targetMiss}>
                          ✗ Target not achievable. Earliest is{" "}
                          {fmtWeekCommencing(result.bestFitter.installStart)}
                          <div style={styles.slotCardSubdate}>
                            {workingDaysBetween(
                              parseISO(hypoJob.targetInstallWeek),
                              result.bestFitter.installStart,
                              holidays
                            )} working days late
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Production timeline */}
                  <div style={{ marginTop: 14 }}>
                    <div style={styles.fieldGroupLabel}>Full production timeline</div>
                    {result.bestFitter.tasks.map((t, i) => (
                      <div key={i} style={styles.timelineRow}>
                        <span style={{ ...styles.timelineDot, background: STAGE_COLORS[t.stage] }} />
                        <span style={styles.timelineStage}>{STAGE_LABELS[t.stage]}</span>
                        <span style={styles.timelineDate}>
                          {fmtDate(t.start)}
                          {t.days > 1 && ` · ${t.days}d`}
                        </span>
                      </div>
                    ))}
                  </div>

                  <button
                    style={{ ...styles.btnPrimary, width: "100%", marginTop: 16, justifyContent: "center" }}
                    onClick={() => {
                      // Convert the hypothetical to a real job, with the best fitter pre-selected
                      const realJob = {
                        ...hypoJob,
                        installer: result.bestFitter.installer,
                      };
                      onConvertToJob(realJob);
                    }}
                  >
                    Add to schedule with {result.bestFitter.installer}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function SettingsModal({ settings, setSettings, onClose }) {
  const [holidayInput, setHolidayInput] = useState("");
  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={styles.modal} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span>Settings</span>
          <button style={styles.iconBtn} onClick={onClose}><X size={14} /></button>
        </div>
        <div style={styles.modalBody}>
          <div style={styles.field}>
            <label style={styles.label}>Schedule start date</label>
            <input
              type="date"
              style={styles.input}
              value={settings.startDate}
              onChange={e => setSettings({ ...settings, startDate: e.target.value, historyStartDate: settings.historyStartDate || settings.startDate })}
            />
          </div>
          <div style={{ ...styles.field, padding: 8, background: "#0f0f0f", border: "1px solid #2a2a2a", fontSize: 10, color: "#888" }}>
            Install duration by cabinet count:<br/>
            ≤20 cabs = 4d · 21–27 = 5d · 28–33 = 6d · 34+ = 7d<br/>
            Siblings (same customer) use their combined cabinet count.
          </div>
          <div style={styles.field}>
            <label style={styles.label}>Working days: re-assembly end → install start (dispatch)</label>
            <input
              type="number" min="0"
              style={styles.input}
              value={settings.dispatchGapDays ?? 1}
              onChange={e => setSettings({ ...settings, dispatchGapDays: parseInt(e.target.value) || 0 })}
            />
          </div>
          <div style={styles.field}>
            <label style={styles.label}>Working days: install start → worktop template</label>
            <input
              type="number" min="0"
              style={styles.input}
              value={settings.templateDaysAfterInstall ?? 7}
              onChange={e => setSettings({ ...settings, templateDaysAfterInstall: parseInt(e.target.value) || 0 })}
            />
          </div>
          <div style={styles.field}>
            <label style={styles.label}>Working days: template → worktop install</label>
            <input
              type="number" min="0"
              style={styles.input}
              value={settings.worktopInstallDaysAfterTemplate ?? 7}
              onChange={e => setSettings({ ...settings, worktopInstallDaysAfterTemplate: parseInt(e.target.value) || 0 })}
            />
          </div>
          <div style={styles.row2}>
            <div style={styles.field}>
              <label style={styles.label}>Workshop buffer: ideal (days)</label>
              <input
                type="number" min="0"
                style={styles.input}
                value={settings.workshopBufferIdealDays ?? 3}
                onChange={e => setSettings({ ...settings, workshopBufferIdealDays: parseInt(e.target.value) || 0 })}
              />
            </div>
            <div style={styles.field}>
              <label style={styles.label}>Workshop buffer: minimum (days)</label>
              <input
                type="number" min="0"
                style={styles.input}
                value={settings.workshopBufferMinDays ?? 1}
                onChange={e => setSettings({ ...settings, workshopBufferMinDays: parseInt(e.target.value) || 0 })}
              />
            </div>
          </div>
          <div style={styles.field}>
            <label style={styles.label}>Workshop closures (extra to UK bank holidays)</label>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="date"
                style={{ ...styles.input, flex: 1 }}
                value={holidayInput}
                onChange={e => setHolidayInput(e.target.value)}
              />
              <button
                style={styles.btnPrimary}
                onClick={() => {
                  if (holidayInput && !settings.holidays.includes(holidayInput)) {
                    setSettings({ ...settings, holidays: [...settings.holidays, holidayInput].sort() });
                    setHolidayInput("");
                  }
                }}
              >Add</button>
            </div>
            <div style={styles.holidayList}>
              {(settings.holidays || []).map(h => (
                <div key={h} style={styles.holidayItem}>
                  <span>{fmtUK(h)}</span>
                  <button
                    style={styles.iconBtn}
                    onClick={() => setSettings({
                      ...settings,
                      holidays: settings.holidays.filter(x => x !== h)
                    })}
                  ><X size={10} /></button>
                </div>
              ))}
              {(!settings.holidays || settings.holidays.length === 0) && (
                <div style={{ color: "#9b8f7e", fontSize: 11, padding: 8, fontStyle: "italic" }}>
                  UK bank holidays are applied automatically. Add any extra workshop closures here.
                </div>
              )}
            </div>
          </div>

          {/* --- Fitter holidays --- */}
          <FitterHolidaySettings
            settings={settings}
            setSettings={setSettings}
          />
        </div>
      </div>
    </div>
  );
}

// Sub-component for managing per-fitter holiday ranges
function FitterHolidaySettings({ settings, setSettings }) {
  const [editFitter, setEditFitter] = useState("Steve");
  const [editStart, setEditStart] = useState("");
  const [editEnd, setEditEnd] = useState("");
  const [editNote, setEditNote] = useState("");

  const add = () => {
    if (!editStart || !editEnd) return;
    if (editStart > editEnd) return;
    const newHol = {
      id: "fh_" + Math.random().toString(36).slice(2, 9),
      fitter: editFitter,
      start: editStart,
      end: editEnd,
      note: editNote || undefined,
    };
    setSettings({
      ...settings,
      fitterHolidays: [...(settings.fitterHolidays || []), newHol]
        .sort((a, b) => a.start.localeCompare(b.start)),
    });
    setEditStart("");
    setEditEnd("");
    setEditNote("");
  };

  const remove = (id) => {
    setSettings({
      ...settings,
      fitterHolidays: (settings.fitterHolidays || []).filter(h => h.id !== id),
    });
  };

  // Group by fitter for display
  const byFitter = { Steve: [], Thompson: [], Luke: [] };
  (settings.fitterHolidays || []).forEach(h => {
    if (byFitter[h.fitter]) byFitter[h.fitter].push(h);
  });

  return (
    <div style={styles.field}>
      <label style={styles.label}>Fitter holidays</label>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr auto", gap: 6, marginBottom: 8 }}>
        <select
          style={styles.input}
          value={editFitter}
          onChange={e => setEditFitter(e.target.value)}
        >
          {FITTERS.map(f => <option key={f} value={f}>{f}</option>)}
        </select>
        <input
          type="date"
          style={styles.input}
          value={editStart}
          onChange={e => setEditStart(e.target.value)}
          placeholder="Start"
        />
        <input
          type="date"
          style={styles.input}
          value={editEnd}
          onChange={e => setEditEnd(e.target.value)}
          placeholder="End"
        />
        <button style={styles.btnPrimary} onClick={add}>Add</button>
      </div>
      <input
        type="text"
        style={{ ...styles.input, marginBottom: 8 }}
        value={editNote}
        onChange={e => setEditNote(e.target.value)}
        placeholder="Note (optional)"
      />
      <div style={styles.holidayList}>
        {FITTERS.map(f => {
          const hols = byFitter[f] || [];
          if (hols.length === 0) return null;
          return (
            <div key={f}>
              <div style={{
                padding: "5px 10px",
                fontSize: 10,
                letterSpacing: "0.12em",
                color: FITTER_CONFIG[f].color,
                textTransform: "uppercase",
                fontWeight: 600,
                borderBottom: "1px solid #e8dfca",
                background: "#fdfaf2",
              }}>{f}</div>
              {hols.map(h => (
                <div key={h.id} style={styles.holidayItem}>
                  <span>
                    {fmtUK(h.start)} – {fmtUK(h.end)}
                    {h.note && <span style={{ color: "#9b8f7e", marginLeft: 6 }}>· {h.note}</span>}
                  </span>
                  <button
                    style={styles.iconBtn}
                    onClick={() => remove(h.id)}
                  ><X size={10} /></button>
                </div>
              ))}
            </div>
          );
        })}
        {(settings.fitterHolidays || []).length === 0 && (
          <div style={{ color: "#9b8f7e", fontSize: 11, padding: 8, fontStyle: "italic" }}>
            No fitter holidays set. Add date ranges above when fitters book time off.
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================
// STYLES
// ============================================================

const styles = {
  // ============================================================
  // EVIE WILLOW PALETTE
  // Light, warm, hand-crafted feel.
  //   Background: linen / cream
  //   Surfaces:   off-white panels with soft shadows
  //   Text:       warm charcoal (#3a342c)
  //   Accent:     sage (#7a8b6f)
  //   Warm:       terracotta (#a5614f)
  //   Muted:      taupe / warm grey for borders
  // Typography:   classic serif headings, warm sans body
  // ============================================================

  // --- Layout ---
  app: {
    fontFamily: "'Inter', -apple-system, 'Segoe UI', sans-serif",
    background: "#f5f0e6",
    color: "#3a342c",
    minHeight: "100vh",
    fontSize: 13,
  },
  loading: {
    padding: 60,
    textAlign: "center",
    color: "#9b8f7e",
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
    fontSize: 18,
    fontStyle: "italic",
  },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "20px 32px",
    borderBottom: "1px solid #d9cfba",
    background: "#faf6ec",
  },
  brand: {
    fontSize: 22,
    fontWeight: 400,
    letterSpacing: "0.18em",
    color: "#3a342c",
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  subbrand: {
    fontSize: 11,
    color: "#9b8f7e",
    marginTop: 4,
    letterSpacing: "0.08em",
    fontStyle: "italic",
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  headerActions: {
    display: "flex",
    gap: 8,
    alignItems: "center",
  },
  updatePromptBar: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    padding: "10px 24px",
    background: "#fdfaf2",
    borderBottom: "1px solid #d9cfba",
  },
  updatePromptLabel: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    color: "#7a6a55",
    letterSpacing: "0.04em",
    flexShrink: 0,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
    fontStyle: "italic",
    fontSize: 13,
  },
  updatePromptInput: {
    flex: 1,
    background: "#fffefb",
    border: "1px solid #d9cfba",
    color: "#3a342c",
    padding: "7px 11px",
    fontSize: 12,
    fontFamily: "inherit",
    borderRadius: 3,
  },

  // --- Buttons ---
  btnPrimary: {
    background: "#7a8b6f",
    color: "#faf6ec",
    border: "none",
    padding: "9px 16px",
    fontSize: 12,
    fontWeight: 500,
    letterSpacing: "0.08em",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    fontFamily: "inherit",
    textTransform: "uppercase",
    borderRadius: 3,
    transition: "background 0.15s",
  },
  btnSecondary: {
    background: "transparent",
    color: "#7a8b6f",
    border: "1px solid #7a8b6f",
    padding: "9px 16px",
    fontSize: 12,
    fontWeight: 500,
    letterSpacing: "0.08em",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    fontFamily: "inherit",
    textTransform: "uppercase",
    borderRadius: 3,
  },
  btnGhost: {
    background: "transparent",
    color: "#9b8f7e",
    border: "1px solid #d9cfba",
    padding: "9px 11px",
    fontSize: 12,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    fontFamily: "inherit",
    borderRadius: 3,
  },
  btnDanger: {
    background: "transparent",
    color: "#a5614f",
    border: "1px solid #a5614f",
    padding: "6px 11px",
    fontSize: 11,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontFamily: "inherit",
    marginTop: 8,
    borderRadius: 3,
  },
  btnWarning: {
    background: "#f4ecd9",
    color: "#a07a3a",
    border: "1px solid #d4ae6a",
    padding: "9px 13px",
    fontSize: 12,
    fontWeight: 500,
    letterSpacing: "0.06em",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    fontFamily: "inherit",
    borderRadius: 3,
  },
  btnReminder: {
    background: "#f5e7d4",
    color: "#a5614f",
    border: "1px solid #c89072",
    padding: "9px 13px",
    fontSize: 12,
    fontWeight: 500,
    letterSpacing: "0.06em",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    fontFamily: "inherit",
    borderRadius: 3,
  },
  btnPrimarySm: {
    background: "#7a8b6f",
    color: "#faf6ec",
    border: "none",
    padding: "5px 11px",
    fontSize: 11,
    fontWeight: 500,
    cursor: "pointer",
    fontFamily: "inherit",
    borderRadius: 3,
  },
  btnGhostSm: {
    background: "transparent",
    color: "#7a6a55",
    border: "1px solid #d9cfba",
    padding: "5px 10px",
    fontSize: 11,
    cursor: "pointer",
    fontFamily: "inherit",
    borderRadius: 3,
  },
  btnGhostFull: {
    background: "transparent",
    color: "#9b8f7e",
    border: "1px dashed #c8bca3",
    padding: "8px",
    fontSize: 11,
    cursor: "pointer",
    width: "100%",
    fontFamily: "inherit",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    borderRadius: 3,
  },
  iconBtn: {
    background: "transparent",
    border: "none",
    color: "#9b8f7e",
    cursor: "pointer",
    padding: 4,
    display: "inline-flex",
    alignItems: "center",
  },

  // --- Main layout ---
  main: {
    display: "grid",
    gridTemplateColumns: "340px 1fr",
    height: "calc(100vh - 130px)",
  },

  // --- Job list ---
  jobList: {
    borderRight: "1px solid #d9cfba",
    overflowY: "auto",
    background: "#faf6ec",
  },
  jobListHeader: {
    padding: "14px 18px",
    fontSize: 10,
    letterSpacing: "0.22em",
    color: "#9b8f7e",
    borderBottom: "1px solid #e3dac4",
    position: "sticky",
    top: 0,
    background: "#faf6ec",
    zIndex: 1,
    fontWeight: 500,
    textTransform: "uppercase",
  },
  empty: {
    padding: 28,
    color: "#9b8f7e",
    textAlign: "center",
    fontStyle: "italic",
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
    fontSize: 14,
  },
  jobRow: {
    borderBottom: "1px solid #e8dfca",
  },
  jobRowActive: {
    background: "#f0e9d8",
    boxShadow: "inset 3px 0 0 #7a8b6f",
  },
  jobRowSummary: {
    padding: "14px 18px",
    cursor: "pointer",
  },
  jobName: {
    fontSize: 14,
    fontWeight: 500,
    color: "#3a342c",
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  jobMeta: {
    fontSize: 11,
    color: "#9b8f7e",
    marginTop: 4,
    letterSpacing: "0.04em",
  },
  jobInstallWeek: {
    fontSize: 11,
    color: "#7a8b6f",
    marginTop: 4,
    letterSpacing: "0.04em",
    fontWeight: 500,
  },
  jobEditor: {
    padding: "10px 18px 18px",
    borderTop: "1px solid #e8dfca",
    background: "#fdfaf2",
  },

  // --- Form fields ---
  field: {
    marginBottom: 12,
  },
  fieldGroup: {
    marginBottom: 16,
    paddingBottom: 12,
    borderBottom: "1px dashed #d9cfba",
  },
  fieldGroupLabel: {
    fontSize: 9,
    letterSpacing: "0.22em",
    color: "#9b8f7e",
    marginBottom: 8,
    fontWeight: 500,
    textTransform: "uppercase",
  },
  label: {
    display: "block",
    fontSize: 10,
    color: "#7a6a55",
    marginBottom: 5,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    fontWeight: 500,
  },
  labelSm: {
    display: "block",
    fontSize: 9,
    color: "#9b8f7e",
    marginBottom: 4,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    fontWeight: 500,
  },
  input: {
    width: "100%",
    background: "#fffefb",
    border: "1px solid #d9cfba",
    color: "#3a342c",
    padding: "8px 10px",
    fontSize: 13,
    fontFamily: "inherit",
    boxSizing: "border-box",
    borderRadius: 3,
  },
  numInput: {
    width: 56,
    background: "#fffefb",
    border: "1px solid #d9cfba",
    color: "#3a342c",
    padding: "5px 8px",
    fontSize: 12,
    fontFamily: "inherit",
    textAlign: "right",
    borderRadius: 3,
  },
  row2: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: 10,
  },

  // --- Cabinet rows ---
  cabRow: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    marginBottom: 6,
  },
  cabSwatch: {
    width: 10,
    height: 10,
    borderRadius: 2,
    flexShrink: 0,
  },
  cabLabel: {
    flex: 1,
    fontSize: 12,
  },
  cabRate: {
    fontSize: 9,
    color: "#9b8f7e",
    letterSpacing: "0.05em",
  },

  // --- Gantt ---
  gantt: {
    overflow: "hidden",
    background: "#f5f0e6",
    display: "flex",
    flexDirection: "column",
  },
  ganttScroll: {
    overflowX: "auto",
    overflowY: "auto",
    flex: 1,
  },
  ganttMonths: {
    height: 26,
    position: "sticky",
    top: 0,
    zIndex: 5,
    borderBottom: "1px solid #d9cfba",
    background: "#faf6ec",
  },
  ganttMonth: {
    position: "absolute",
    top: 0,
    bottom: 0,
    fontSize: 11,
    letterSpacing: "0.22em",
    color: "#7a6a55",
    textTransform: "uppercase",
    display: "flex",
    alignItems: "center",
    paddingLeft: 12,
    borderRight: "1px solid #e3dac4",
    fontWeight: 500,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  ganttWeeks: {
    height: 24,
    position: "sticky",
    top: 26,
    zIndex: 5,
    borderBottom: "1px solid #d9cfba",
    background: "#f5ecd8",
  },
  ganttWeek: {
    position: "absolute",
    top: 0,
    bottom: 0,
    fontSize: 10,
    color: "#7a6a55",
    letterSpacing: "0.06em",
    display: "flex",
    alignItems: "center",
    paddingLeft: 10,
    borderRight: "1px solid #d9cfba",
    fontWeight: 500,
  },
  ganttDays: {
    height: 44,
    display: "flex",
    position: "sticky",
    top: 50,
    zIndex: 5,
    borderBottom: "1px solid #d9cfba",
    background: "#faf6ec",
    boxShadow: "0 2px 4px rgba(58,52,44,0.08)",
  },
  ganttDay: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 10,
    color: "#7a6a55",
    boxSizing: "border-box",
  },
  ganttDayNum: {
    fontWeight: 500,
    fontSize: 14,
    lineHeight: 1.1,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  ganttDayDow: {
    fontSize: 9,
    opacity: 0.7,
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    marginBottom: 1,
  },
  ganttRow: {
    position: "relative",
    borderBottom: "1px solid #e8dfca",
  },
  ganttJobLabel: {
    position: "sticky",
    left: 6,
    top: 4,
    fontSize: 11,
    color: "#3a342c",
    letterSpacing: "0.04em",
    pointerEvents: "none",
    width: "fit-content",
    background: "rgba(245,240,230,0.92)",
    padding: "2px 7px",
    borderRadius: 3,
    zIndex: 2,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
    fontWeight: 500,
  },

  // --- Legend ---
  legend: {
    padding: "12px 18px",
    borderTop: "1px solid #d9cfba",
    background: "#faf6ec",
    display: "flex",
    gap: 18,
    flexWrap: "wrap",
    fontSize: 11,
    color: "#7a6a55",
  },
  legendItem: {
    display: "flex",
    alignItems: "center",
    gap: 6,
  },
  legendSwatch: {
    width: 10,
    height: 10,
    borderRadius: 2,
  },
  legendDivider: {
    width: 1,
    height: 14,
    background: "#d9cfba",
    margin: "0 6px",
  },

  // --- Modals ---
  modalOverlay: {
    position: "fixed",
    top: 0, left: 0, right: 0, bottom: 0,
    background: "rgba(58,52,44,0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 100,
  },
  modal: {
    background: "#faf6ec",
    border: "1px solid #d9cfba",
    width: 400,
    maxHeight: "80vh",
    display: "flex",
    flexDirection: "column",
    borderRadius: 6,
    boxShadow: "0 12px 40px rgba(58,52,44,0.18)",
  },
  modalHeader: {
    padding: "16px 20px",
    borderBottom: "1px solid #d9cfba",
    fontSize: 14,
    letterSpacing: "0.06em",
    color: "#3a342c",
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
    fontWeight: 500,
  },
  modalBody: {
    padding: 18,
    overflowY: "auto",
  },
  holidayList: {
    marginTop: 8,
    border: "1px solid #d9cfba",
    maxHeight: 150,
    overflowY: "auto",
    borderRadius: 3,
    background: "#fffefb",
  },
  holidayItem: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "5px 10px",
    fontSize: 11,
    borderBottom: "1px solid #e8dfca",
  },

  // --- Warning modal ---
  warningJobGroup: {
    marginBottom: 14,
    padding: "10px 0",
    borderBottom: "1px solid #e8dfca",
  },
  warningJobHeader: {
    fontSize: 12,
    color: "#3a342c",
    fontWeight: 500,
    letterSpacing: "0.06em",
    marginBottom: 8,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  warningItemRow: {
    display: "flex",
    alignItems: "flex-start",
    gap: 10,
    marginBottom: 6,
    lineHeight: 1.5,
  },
  warningTypeTag: {
    fontSize: 9,
    fontWeight: 600,
    letterSpacing: "0.12em",
    color: "#faf6ec",
    padding: "2px 7px",
    borderRadius: 2,
    minWidth: 50,
    textAlign: "center",
    flexShrink: 0,
    marginTop: 1,
  },

  // --- Reminder modal ---
  reminderRow: {
    display: "flex",
    alignItems: "flex-start",
    gap: 10,
    padding: "12px 0",
    borderBottom: "1px solid #e8dfca",
  },
  reminderJobName: {
    fontSize: 14,
    fontWeight: 500,
    color: "#3a342c",
    marginBottom: 4,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  reminderDates: {
    fontSize: 11,
    color: "#7a6a55",
    lineHeight: 1.5,
  },

  // --- Features editor ---
  impactSummary: {
    fontSize: 9,
    color: "#7a8b6f",
    marginLeft: 8,
    letterSpacing: "0.04em",
    textTransform: "none",
    fontWeight: 400,
  },
  featureRow: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "6px 8px",
    background: "#fffefb",
    border: "1px solid #d9cfba",
    marginBottom: 4,
    fontSize: 11,
    borderRadius: 3,
  },
  featureLabel: {
    flex: 1,
    color: "#3a342c",
  },
  featureUnit: {
    fontSize: 9,
    color: "#9b8f7e",
    letterSpacing: "0.04em",
  },
  featureAddRow: {
    display: "flex",
    gap: 4,
    marginTop: 4,
  },

  // --- What-if results ---
  whatIfResults: {
    background: "#fdfaf2",
    border: "1px solid #d9cfba",
    padding: 16,
    borderRadius: 4,
  },
  slotCard: {
    background: "#faf6ec",
    border: "2px solid #7a8b6f",
    padding: 14,
    borderRadius: 4,
  },
  slotCardHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 6,
  },
  slotCardTag: {
    fontSize: 9,
    background: "#7a8b6f",
    color: "#faf6ec",
    padding: "2px 8px",
    fontWeight: 600,
    letterSpacing: "0.12em",
    borderRadius: 2,
  },
  slotCardFitter: {
    fontSize: 11,
    color: "#7a6a55",
    letterSpacing: "0.05em",
  },
  slotCardDate: {
    fontSize: 18,
    color: "#3a342c",
    fontWeight: 500,
    marginTop: 6,
    fontFamily: "'Cormorant Garamond', 'Georgia', serif",
  },
  slotCardSubdate: {
    fontSize: 11,
    color: "#7a6a55",
    marginTop: 3,
  },
  slotWarnings: {
    marginTop: 10,
    fontSize: 10,
    color: "#a5614f",
  },
  fitterRow: {
    display: "flex",
    alignItems: "center",
    padding: "6px 0",
    borderBottom: "1px solid #e8dfca",
    fontSize: 12,
  },
  fitterName: {
    flex: 1,
    color: "#3a342c",
  },
  fitterSwatch: {
    width: 10,
    height: 10,
    borderRadius: 2,
    marginRight: 6,
    flexShrink: 0,
  },
  fitterDate: {
    color: "#7a6a55",
    fontSize: 11,
  },
  fitterFlag: {
    marginLeft: 6,
    color: "#a5614f",
    fontSize: 10,
  },
  targetHit: {
    background: "#ecf0e2",
    border: "1px solid #7a8b6f",
    padding: 10,
    fontSize: 12,
    color: "#5a6e50",
    borderRadius: 3,
  },
  targetMiss: {
    background: "#f5e3dc",
    border: "1px solid #a5614f",
    padding: 10,
    fontSize: 12,
    color: "#a5614f",
    borderRadius: 3,
  },
  timelineRow: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    padding: "5px 0",
    fontSize: 12,
    borderBottom: "1px solid #e8dfca",
  },
  timelineDot: {
    width: 9,
    height: 9,
    borderRadius: "50%",
    flexShrink: 0,
  },
  timelineStage: {
    flex: 1,
    color: "#7a6a55",
    fontSize: 10,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
  },
  timelineDate: {
    color: "#3a342c",
    fontSize: 11,
  },
};

// ============================================================
// WORKSHOP FLOOR BOARD (?board=1)
// ============================================================
// Reads today's plan from the day layout the scheduler already produces.
// The floor taps a counter as cabinets clear each stage; those actuals write
// straight to storage (debounced, shared) for the office to see, but never
// touch a schedule date directly — see Part E (variance review) in the App
// component for the reviewed, person-in-the-loop path back into production
// dates. Install weeks are never touched by this board, full stop.

// Build the morning brief the board reads: today's slice of the day layout,
// renamed to the shape the board expects (`planned`, not `cabinets`), plus
// the full job list for the "add another job" (off-plan) picker.
function buildMorningBrief(scheduled, dayLayout, todayKey) {
  const today = dayLayout[todayKey] || {};
  const mapEntries = (arr) => (arr || []).map(e => ({
    jobId: e.jobId, jobName: e.jobName, batch: e.batch, planned: e.cabinets, colour: e.colour, mix: e.mix,
  }));
  const stages = {
    cnc: mapEntries(today.cnc),
    prep: mapEntries(today.prep),
    bench: mapEntries(today.bench),
    spray: mapEntries(today.spray),
    pad: mapEntries(today.pad),
    reasm: mapEntries(today.reasm),
  };
  const allJobs = scheduled
    .filter(j => j.name && totalCabinets(j) > 0)
    .map(j => ({ jobId: j.id, jobName: j.name, batch: 1, planned: 0, colour: j.colour || { name: "", hex: "" }, mix: j.cabinets }));
  return { stages, allJobs };
}

// Monday of the week containing `d` — a plain-Date version of mountFloorBoard's
// own internal mondayOf, needed one level up (in the React FloorBoard
// component) to build a whole week's worth of morning briefs rather than
// just today's.
function mondayOfDate(d) {
  const m = new Date(d.getTime());
  const dow = m.getDay();
  m.setDate(m.getDate() + (dow === 0 ? -6 : 1 - dow));
  return m;
}

const FLOOR_BOARD_CSS = `
  .floor-board-root{--linen:#f5f0e6; --panel:#faf6ec; --panel2:#fdfaf2;
    --ink:#3a342c; --ink2:#7a6a55; --ink3:#9b8f7e;
    --rule:#d9cfba; --rule2:#e8dfca;
    --sage:#7a8b6f; --sage-bg:#ecf0e2;
    --clay:#a5614f; --clay-bg:#f5e3dc;
    --honey:#c9a961; --honey-bg:#f4ecd9;
    --slate:#6e8794; --lav:#9c8aaa;
    background:var(--linen);color:var(--ink);
    font-family:Inter,-apple-system,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased;
    min-height:100vh;}
  .floor-board-root .serif{font-family:'Cormorant Garamond',Georgia,serif}
  .floor-board-root .wrap{max-width:1880px;margin:0 auto;padding:10px 24px 12px}
  .floor-board-root .top{display:flex;justify-content:space-between;align-items:flex-end;
    border-bottom:1px solid var(--rule);padding-bottom:10px}
  .floor-board-root .brand{font-size:26px;letter-spacing:.2em;font-weight:400}
  .floor-board-root .sub{font-size:13px;color:var(--ink3);letter-spacing:.09em;font-style:italic;margin-top:3px}
  .floor-board-root .today-date{font-size:22px;font-weight:500;text-align:right}
  .floor-board-root .today-sub{font-size:12px;color:var(--ink2);letter-spacing:.08em;text-transform:uppercase;text-align:right;margin-top:2px}
  .floor-board-root .pipe{display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px;margin:14px 0 12px}
  .floor-board-root .pipe-seg{background:var(--panel);border:1px solid var(--rule);border-radius:4px;
    padding:8px 11px 10px;flex:1 1 150px;min-width:0}
  .floor-board-root .pipe-name{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink2);font-weight:500}
  .floor-board-root .pipe-cap{font-size:27px;font-weight:500;line-height:1.05;margin-top:4px}
  .floor-board-root .pipe-cap span{font-size:13px;color:var(--ink2);letter-spacing:.05em;font-weight:400}
  .floor-board-root .pipe-style{font-size:11px;color:var(--ink3);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .floor-board-root .weekstrip{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:14px}
  .floor-board-root .wk{background:var(--panel);border:1px solid var(--rule);border-radius:6px;padding:10px 15px}
  .floor-board-root .wk-num{font-size:30px;font-weight:500;line-height:1}
  .floor-board-root .wk-lbl{font-size:12px;color:var(--ink2);margin-top:3px}
  .floor-board-root .wk-note{font-size:11px;color:var(--ink3);margin-top:2px}
  .floor-board-root .wk.behind{border-color:var(--clay);background:var(--clay-bg)}
  .floor-board-root .wk.behind .wk-num{color:var(--clay)}
  .floor-board-root h2.sec{font-size:12px;letter-spacing:.24em;text-transform:uppercase;color:var(--ink3);
    font-weight:600;margin:0 0 8px;font-family:Inter,sans-serif}
  .floor-board-root .stages{display:flex;flex-wrap:wrap;gap:10px}
  .floor-board-root .card{background:var(--panel);border:1px solid var(--rule);border-radius:6px;padding:11px 13px 12px;
    flex:1 1 190px;min-width:0}
  .floor-board-root .card.done{background:var(--sage-bg);border-color:var(--sage)}
  .floor-board-root .card.behind{background:var(--clay-bg);border-color:var(--clay)}
  .floor-board-root .card-head{display:flex;justify-content:space-between;align-items:baseline}
  .floor-board-root .card-name{font-size:16px;font-weight:500;letter-spacing:.02em}
  .floor-board-root .card-tgt{font-size:12px;color:var(--ink2);letter-spacing:.06em}
  .floor-board-root .chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 3px;min-height:24px}
  .floor-board-root .chip{background:var(--panel2);border:1px solid var(--rule2);border-radius:4px;
    padding:4px 8px;font-size:12px;color:var(--ink2);display:flex;align-items:center;gap:6px;
    font-family:Inter,sans-serif;cursor:pointer;font-weight:400}
  .floor-board-root .chip[aria-pressed="true"]{border:2px solid var(--ink);background:#fff;color:var(--ink);padding:3px 7px;font-weight:500}
  .floor-board-root .chip.offplan{border-style:dashed;border-color:var(--honey)}
  .floor-board-root .chip-add{border-style:dashed;color:var(--ink3)}
  .floor-board-root .chip-add:disabled{cursor:default;opacity:.5}
  .floor-board-root .chip-n{font-weight:500;color:var(--ink)}
  .floor-board-root .swatch{display:inline-block;width:11px;height:11px;border-radius:2px;
    border:1px solid rgba(58,52,44,.25);flex:none}
  .floor-board-root .count-row{display:flex;align-items:flex-end;gap:10px;margin-top:5px}
  .floor-board-root .count{font-size:44px;font-weight:500;line-height:.9;min-width:52px}
  .floor-board-root .of{font-size:15px;color:var(--ink2);padding-bottom:5px}
  .floor-board-root .behind-pill{font-size:11px;letter-spacing:.1em;text-transform:uppercase;padding:3px 8px;
    border-radius:3px;background:var(--clay-bg);color:var(--clay);font-weight:600;margin-bottom:8px}
  .floor-board-root .done-pill{font-size:11px;letter-spacing:.1em;text-transform:uppercase;padding:3px 8px;
    border-radius:3px;background:var(--sage-bg);color:#5a6e50;font-weight:600;margin-bottom:8px}
  .floor-board-root .bar{height:8px;background:var(--rule2);border-radius:4px;margin-top:9px;position:relative}
  .floor-board-root .bar-fill{height:8px;background:var(--sage);border-radius:4px;transition:width .25s}
  .floor-board-root .bar-fill.late{background:var(--clay)}
  .floor-board-root .bar-fill.over{background:var(--honey)}
  .floor-board-root .pace{position:absolute;top:-3px;width:2px;height:14px;background:var(--ink2);border-radius:1px}
  .floor-board-root .btns{display:flex;gap:8px;margin-top:9px}
  .floor-board-root button{font-family:Inter,sans-serif;cursor:pointer;border-radius:4px;font-weight:500}
  .floor-board-root .plus{flex:1;background:var(--sage);color:var(--panel);border:none;
    font-size:22px;padding:10px 0;letter-spacing:.02em;min-height:46px}
  .floor-board-root .plus:active{background:#68785e}
  .floor-board-root .plus:disabled,.floor-board-root .minus:disabled{opacity:.35;cursor:default}
  .floor-board-root .minus{width:56px;background:transparent;color:var(--ink2);border:1px solid var(--rule);font-size:20px;min-height:46px}
  .floor-board-root .plus:focus-visible,.floor-board-root .minus:focus-visible,.floor-board-root .chip:focus-visible{outline:3px solid var(--slate);outline-offset:2px}
  .floor-board-root .yrow{display:flex;justify-content:space-between;align-items:center;
    padding:5px 2px;border-bottom:1px solid var(--rule2);font-size:14px}
  .floor-board-root .ynum{display:flex;align-items:baseline;gap:9px}
  .floor-board-root .yactual{font-size:18px;font-weight:500;min-width:34px;text-align:right}
  .floor-board-root .ytgt{font-size:12px;color:var(--ink3)}
  .floor-board-root .pill{font-size:11px;letter-spacing:.12em;padding:3px 9px;border-radius:3px;font-weight:600;min-width:52px;text-align:center}
  .floor-board-root .hit{background:var(--sage-bg);color:#5a6e50}
  .floor-board-root .miss{background:var(--clay-bg);color:var(--clay)}
  .floor-board-root .notice{margin-top:8px;padding:6px 12px;border:1px dashed var(--rule);border-radius:4px;
    font-size:11px;color:var(--ink3);line-height:1.4}
  .floor-board-root .bottom-row{display:flex;flex-wrap:wrap;gap:24px;margin-top:10px}
  .floor-board-root .yesterday-wrap{flex:1 1 320px;min-width:0;max-width:520px}
  .floor-board-root .notes-wrap{flex:1 1 320px;min-width:0;max-width:420px}
  .floor-board-root #yesterday{display:flex;flex-wrap:wrap;column-gap:20px}
  .floor-board-root #yesterday .yrow{flex:1 1 45%}
  .floor-board-root .note-row{display:flex;gap:8px;margin-bottom:10px}
  .floor-board-root .note-row input{flex:1;border:1px solid var(--rule);border-radius:4px;padding:9px 12px;
    font-size:13px;background:#fff;color:var(--ink);font-family:Inter,sans-serif}
  .floor-board-root .note-row button{background:var(--sage);color:var(--panel);border:none;border-radius:4px;
    padding:9px 16px;font-size:13px;cursor:pointer;font-family:Inter,sans-serif}
  .floor-board-root .note-item{background:var(--panel2);border:1px dashed var(--clay);border-radius:4px;
    padding:9px 12px;font-size:13px;color:var(--ink2);line-height:1.5;margin-bottom:6px}
  .floor-board-root .note-empty{font-size:12px;color:var(--ink3);font-style:italic}
  .floor-board-root .tabbar{display:flex;gap:8px;margin:18px 0 4px}
  .floor-board-root .tabbtn{flex:none;padding:9px 20px;border:1px solid var(--rule);border-radius:4px;
    background:var(--panel);color:var(--ink2);font-size:14px;letter-spacing:.04em;font-family:Inter,sans-serif}
  .floor-board-root .tabbtn[aria-selected="true"]{background:var(--sage);color:var(--panel);border-color:var(--sage)}
  .floor-board-root .batches-wrap{margin-top:14px;max-width:900px}
  .floor-board-root .batch-row{display:flex;gap:8px;margin-bottom:14px}
  .floor-board-root .batch-row input[type="text"]{flex:1;border:1px solid var(--rule);border-radius:4px;padding:9px 12px;
    font-size:13px;background:#fff;color:var(--ink);font-family:Inter,sans-serif}
  .floor-board-root .batch-row input[type="number"]{width:84px;border:1px solid var(--rule);border-radius:4px;padding:9px 10px;
    font-size:13px;background:#fff;color:var(--ink);font-family:Inter,sans-serif}
  .floor-board-root .batch-row button{background:var(--sage);color:var(--panel);border:none;border-radius:4px;
    padding:9px 16px;font-size:13px;cursor:pointer;font-family:Inter,sans-serif}
  .floor-board-root .batch-item{display:flex;justify-content:space-between;align-items:center;background:var(--panel2);
    border:1px solid var(--rule2);border-radius:4px;padding:10px 12px;margin-bottom:8px}
  .floor-board-root .batch-item.done{background:var(--sage-bg);border-color:var(--sage)}
  .floor-board-root .batch-label{font-size:14px;color:var(--ink)}
  .floor-board-root .batch-count{font-size:12px;color:var(--ink3);margin-top:2px}
  .floor-board-root .batch-toggle{display:flex;gap:6px}
  .floor-board-root .batch-toggle button{padding:6px 14px;font-size:12px;border-radius:4px;border:1px solid var(--rule);
    background:#fff;color:var(--ink2);font-family:Inter,sans-serif;cursor:pointer}
  .floor-board-root .batch-toggle button.yes[aria-pressed="true"]{background:var(--sage-bg);color:#5a6e50;border-color:var(--sage);font-weight:600}
  .floor-board-root .wp-status{font-size:12px;color:var(--ink2);margin:0 0 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
  .floor-board-root .wp-status button{border:1px solid var(--rule);background:transparent;border-radius:4px;padding:4px 10px;font-size:12px;color:var(--ink2);cursor:pointer}
  .floor-board-root .wp-status button:hover{border-color:var(--clay);color:var(--clay)}
  .floor-board-root .wp-notice{font-size:12px;color:var(--ink3);margin:-4px 0 14px;max-width:640px}
  .floor-board-root .wp-grid{display:flex;flex-wrap:wrap;gap:12px}
  .floor-board-root .wp-day{background:var(--panel);border:1px solid var(--rule);border-radius:6px;
    padding:12px 13px 14px;flex:1 1 220px;min-width:0}
  .floor-board-root .wp-day-name{font-size:17px;font-weight:500;margin-bottom:8px}
  .floor-board-root .wp-stage{margin-bottom:10px}
  .floor-board-root .wp-stage-name{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--ink3);
    font-weight:600;margin-bottom:4px}
  .floor-board-root .wp-row{display:flex;align-items:center;justify-content:space-between;gap:8px;
    padding:4px 0}
  .floor-board-root .wp-job{font-size:13px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;
    white-space:nowrap;flex:1}
  .floor-board-root .wp-input{width:56px;flex:none;border:1px solid var(--rule);border-radius:4px;
    padding:5px 7px;font-size:13px;text-align:right;font-family:Inter,sans-serif;color:var(--ink);background:#fff}
  .floor-board-root .wp-input:focus{outline:2px solid var(--sage);outline-offset:1px}
  .floor-board-root .wp-remove{flex:none;width:22px;height:22px;border:1px solid var(--rule);border-radius:4px;
    background:#fff;color:var(--ink3);font-size:14px;line-height:1;padding:0;font-family:Inter,sans-serif}
  .floor-board-root .wp-remove:hover{border-color:var(--clay);color:var(--clay)}
  .floor-board-root .wp-add{width:100%;margin-top:4px;padding:5px 4px;border:1px dashed var(--rule);border-radius:4px;
    background:transparent;color:var(--ink3);font-size:11px;font-family:Inter,sans-serif;text-align:center;cursor:pointer}
  .floor-board-root .wp-add:hover{border-color:var(--sage);color:#5a6e50}
  .floor-board-root .wp-add:disabled{cursor:default;opacity:.5}
  .floor-board-root .wp-empty{font-size:12px;color:var(--ink3);font-style:italic;margin-bottom:2px}
  .floor-board-root .batch-toggle button.no[aria-pressed="true"]{background:var(--clay-bg);color:var(--clay);border-color:var(--clay);font-weight:600}
  .floor-board-root .batch-empty{font-size:12px;color:var(--ink3);font-style:italic}
  .floor-board-root .sp-summary{background:var(--panel);border:1px solid var(--rule);border-radius:6px;padding:12px 15px;
    margin:14px 0 14px;display:flex;flex-wrap:wrap;gap:10px 28px;align-items:center}
  .floor-board-root .sp-total{font-size:30px;font-weight:500;line-height:1}
  .floor-board-root .sp-total span{font-size:15px;color:var(--ink3);font-weight:400}
  .floor-board-root .sp-eq{font-size:13px;color:var(--ink2);line-height:1.7}
  .floor-board-root .sp-eq b{color:var(--ink);font-weight:500}
  .floor-board-root .sp-sub{font-size:12px;color:var(--ink3);margin-top:2px}
  .floor-board-root .sp-row{display:flex;align-items:center;gap:10px;margin-top:9px}
  .floor-board-root .sp-row-label{flex:1;font-size:14px;color:var(--ink2)}
  .floor-board-root .sp-row-label b{font-size:24px;color:var(--ink);font-weight:500;margin-right:4px}
  .floor-board-root .sp-row .plus{flex:none;width:72px}
  .floor-board-root .spray-break{font-size:12px;color:var(--ink2);margin-top:6px;line-height:1.5}
  .floor-board-root .tabjump{width:100%;margin-top:9px;padding:10px 0;min-height:46px;border:1px dashed var(--honey);
    background:var(--honey-bg);color:var(--ink);font-size:14px}
  .floor-board-root .sp-rates{margin-top:12px;font-size:12px;color:var(--ink3);max-width:760px;line-height:1.5}
  @media (prefers-reduced-motion:reduce){.floor-board-root *{transition:none!important}}
`;

const FLOOR_STAGES = [
  { key: "cnc",   name: "CNC",         colour: "#8a9670" },
  { key: "prep",  name: "Bench prep",  colour: "#7d8a99" },
  { key: "bench", name: "Bench",       colour: "#6e8794" },
  { key: "spray", name: "Spray",       colour: "#c9a961" },
  { key: "pad",   name: "Padding",     colour: "#b9a888" },
  { key: "reasm", name: "Re-assembly", colour: "#9c8aaa" },
];

// --- Sprayshop tab -----------------------------------------------------
// The sprayshop taps each coat as it's finished; the Spray card on "Today"
// shows the cabinet-equivalent total worked out from those taps:
//   painted: primer, mid coat and top coat each count 1/3 of a cabinet
//   Rubio:   doors/frames and internals each count 1/2 of a cabinet
//   lacquer: a cabinet counts 1; drawers and spice racks count their
//            hands-on time as a share of one cabinet's spray time
// One cabinet of spray time: the Spray stage is planned at the painted
// shaker rate (9 a day in an 8.5-hour day), so about 57 minutes.
const SPRAY_MINUTES_PER_CABINET = FULL_DAY_HOURS * 60 / CABINET_TYPES.painted_shaker.rate;
// Hands-on lacquer minutes per item, both coats (lacquer has a pot life, so
// both coats are always the same day; the hour's drying between coats isn't
// counted, as the sprayshop works on other things meanwhile).
//   drawer:     6 min spray (5 in 30 min) + 10 min sanding + 6 min spray = 22
//   spice rack: 6 min spray (5-7) + 15 min sanding + 6 min spray (5-7) = 27
// Both from the sprayshop, 2026-12-17.
const LACQUER_MINUTES = { drawer: 6 + 10 + 6, spiceRack: 6 + 15 + 6 };
// Rounded to the nearest 0.05 of a cabinet so the floor sees round numbers
// (a drawer = 0.4: one kitchen's ~18 drawers ≈ 7 cabinets).
const lacquerWeight = (minutes) => Math.round(minutes / SPRAY_MINUTES_PER_CABINET * 20) / 20;
const SPRAY_SECTIONS = [
  { key: "primer", name: "Primer", sub: "Doors & frames · sometimes internals",
    counters: [{ key: "primer", unit: "cabinet", units: "cabinets", weight: 1 / 3 }] },
  { key: "mid", name: "Mid coat", sub: "Doors & frames · sometimes internals",
    counters: [{ key: "mid", unit: "cabinet", units: "cabinets", weight: 1 / 3 }] },
  { key: "top", name: "Top coat", sub: "Doors & frames · sometimes internals",
    counters: [{ key: "top", unit: "cabinet", units: "cabinets", weight: 1 / 3 }] },
  // Drawers and spice racks: the sprayshop taps each one for the job they
  // picked, up to the totals Harry entered for that job (`batch`
  // names which kind of Harry's batch the counter draws down).
  { key: "lacquer", name: "Lacquer", sub: "Drawers & spice racks · sometimes cabinets",
    counters: [
      { key: "lq_drawer", unit: "drawer", units: "drawers", weight: lacquerWeight(LACQUER_MINUTES.drawer), batch: "drawers" },
      { key: "lq_spice", unit: "spice rack", units: "spice racks", weight: lacquerWeight(LACQUER_MINUTES.spiceRack), batch: "spice" },
      { key: "lq_cab", unit: "cabinet", units: "cabinets", weight: 1 },
    ] },
  { key: "rubio_df", name: "Rubio · doors & frames", sub: "Oiled doors and frames",
    counters: [{ key: "rubio_df", unit: "cabinet", units: "cabinets", weight: 1 / 2 }] },
  { key: "rubio_int", name: "Rubio · internals", sub: "Oiled cabinet internals",
    counters: [{ key: "rubio_int", unit: "cabinet", units: "cabinets", weight: 1 / 2 }] },
];
const SPRAY_COUNTERS = SPRAY_SECTIONS.flatMap(s => s.counters.map(c => ({ ...c, section: s.key })));
const SPRAY_COUNTER_KEYS = SPRAY_COUNTERS.map(c => c.key);

// Harry's batches on the Drawers tab: drawer boxes or spice racks for a job
// he picks (one entry per job: { drawers, spice }). As soon as it's entered
// its job shows on the Sprayshop's Lacquer card, where drawers and spice racks are tapped off one at a time.
// Batches saved before `kind` existed are drawer boxes; before `jobId`
// existed they only had a typed label, which then stands in for the job.
// `lacqueredOn` is from the brief whole-batch "Lacquered" button (17 Dec
// 2026): such a batch counts as fully lacquered, on that day.
const BATCH_KINDS = {
  drawers: { unit: "drawer box", units: "drawer boxes", counter: "lq_drawer" },
  spice:   { unit: "spice rack", units: "spice racks",  counter: "lq_spice" },
};
const batchKind = (b) => (b && b.kind === "spice" ? "spice" : "drawers");
const batchJobKey = (b) => b.jobId || ("label:" + (b.label || "").trim().toLowerCase());
const batchWeight = (b) => SPRAY_COUNTERS.find(c => c.key === BATCH_KINDS[batchKind(b)].counter).weight;
// How many drawer boxes / spice racks an entry holds. Harry now enters one
// entry per job with both totals ({ drawers, spice }); entries from before
// that hold a single `count` of one `kind`.
const entryCounts = (b) => (b.drawers != null || b.spice != null)
  ? { drawers: b.drawers || 0, spice: b.spice || 0 }
  : { drawers: batchKind(b) === "drawers" ? (b.count || 0) : 0, spice: batchKind(b) === "spice" ? (b.count || 0) : 0 };
const batchCountText = (b) => {
  const c = entryCounts(b);
  return Object.keys(BATCH_KINDS).filter(k => c[k])
    .map(k => c[k] + " " + (c[k] === 1 ? BATCH_KINDS[k].unit : BATCH_KINDS[k].units)).join(", ") || "nothing";
};

// Units tapped for one counter — one job's, or all jobs' when jobId is omitted.
function sprayUnits(counts, counterKey, jobId) {
  const m = (counts || {})[counterKey] || {};
  if (jobId !== undefined) return m[jobId] || 0;
  return Object.keys(m).reduce((a, k) => a + m[k], 0);
}
// Cabinet-equivalent of the sprayshop's taps (the equation above).
function sprayEquivalent(counts, jobId) {
  return SPRAY_COUNTERS.reduce((a, c) => a + sprayUnits(counts, c.key, jobId) * c.weight, 0);
}
// Cabinet counts can now be fractional (a primed cabinet is 1/3): show one
// decimal place, and none when it's a whole number.
function fmtCabs(n) {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}
// 0.25 -> "¼", 1/3 -> "⅓" … anything else as a plain decimal (0.4, 1.15).
function fmtWeight(w) {
  const nice = { "1/2": "½", "1/3": "⅓", "2/3": "⅔", "1/4": "¼", "3/4": "¾", "1/5": "⅕", "1/6": "⅙", "1/8": "⅛" };
  for (let d = 1; d <= 12; d++) {
    const n = Math.round(w * d);
    if (n > 0 && Math.abs(n / d - w) < 1e-9) {
      if (d === 1) return String(n);
      if (nice[n + "/" + d]) return nice[n + "/" + d];
      break;
    }
  }
  return String(Math.round(w * 100) / 100);
}

// Mounts the ported board logic against real DOM nodes inside `root`,
// exactly like embedding a non-React widget — React renders the empty
// skeleton once and never touches its insides again, so the board can own
// its own imperative rendering (matching floor_board.html verbatim) without
// fighting React's virtual DOM.
function mountFloorBoard(root, planRef, weekPlanRef, holidaysSet) {
  const iso = fmtISO;
  const store = (typeof window !== "undefined" && window.storage) ? window.storage : null;
  const memory = {};

  // ---------------------------------------------------------------------
  // Storage + sync core.
  //
  // Several devices (wall TV, tablets) edit the same records at once, and
  // each only knows the server as of its last sync. Everything below is
  // built on one rule: every read-modify-write goes through `exclusive()`
  // (one at a time per device) and is a 3-way merge of
  //   baseline (server as of our last sync) / mine (local, incl. unsaved
  //   edits) / fresh (server right now)
  // using the pure functions in floorMerge.js. Counters are ADDITIVE
  // (fresh + our delta), so two devices tapping the same counter both
  // count. A failed read aborts the sync (never treated as "empty", which
  // used to zero the board); a failed save re-queues instead of dropping
  // the tap.
  // ---------------------------------------------------------------------
  // Until a floor2: record has been written, read the old floor: copy so
  // nothing is lost in the changeover. Once the new record exists the old
  // one is never looked at again.
  const legacyKey = (k) => k.replace(/^floor2:/, "floor:");
  async function load(key) {            // null = no such row; THROWS if the read failed
    if (!store) return memory[key] ?? null;
    let r = await store.get(key);
    if (!r?.value && key.startsWith("floor2:")) r = await store.get(legacyKey(key));
    return r?.value ? JSON.parse(r.value) : null;
  }
  // Read with the row's version so the matching write can be conditional.
  async function loadV(key) {
    if (!store) return { value: memory[key] ?? null, version: null, versioned: false };
    if (store.getVersioned) {
      const r = await store.getVersioned(key);
      let value = r.value ? JSON.parse(r.value) : null;
      // Row missing: seed from the old copy but keep version null, so the save
      // below is an insert of the NEW record (and loses cleanly if another
      // device inserts it first).
      if (!value && r.version == null && key.startsWith("floor2:")) {
        const old = await store.getVersioned(legacyKey(key));
        if (old.value) value = JSON.parse(old.value);
      }
      return { value, version: r.version, versioned: true };
    }
    return { value: await load(key), version: null, versioned: false };
  }
  // true = saved; false = another device wrote since we read (caller re-reads
  // and re-merges). Throws if the write itself failed.
  async function saveV(key, val, read) {
    if (!store) { memory[key] = val; return true; }
    if (read.versioned) return store.setIfVersion(key, JSON.stringify(val), read.version);
    await store.set(key, JSON.stringify(val));
    return true;
  }

  let chain = Promise.resolve();
  function exclusive(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  const dirty = new Set();              // which of day/wtd/plan/drawers have unsaved local edits
  let flushTimer = null, retryTimer = null, pullTimer = null;
  function markDirty(name) {
    dirty.add(name);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flushNow, 600);
  }

  const STAGE_KEYS = FLOOR_STAGES.map(s => s.key);
  const pickStages = (rec) => {
    const out = {};
    for (const k of STAGE_KEYS) if (rec && rec[k]) out[k] = rec[k];
    return out;
  };
  // A week saved before the `frozen` flag existed counts as Harry's own once
  // any job was picked for it (extra); the schedule's suggestions are not
  // re-applied over it.
  const anyExtra = (extra) => Object.keys(extra || {}).some(d => Object.keys(extra[d] || {}).some(s => (extra[d][s] || []).length));
  const parsePlan = (raw) => {
    if (!(raw && (raw.targets || raw.removed || raw.extra))) return { targets: raw || {}, removed: {}, extra: {}, frozen: false };   // old shape: the value WAS the targets map
    const extra = raw.extra || {};
    return {
      targets: raw.targets || {}, removed: raw.removed || {}, extra,
      frozen: typeof raw.frozen === "boolean" ? raw.frozen : anyExtra(extra),
    };
  };

  // One entry per thing we save. merge() folds the server copy into local
  // state and returns what to save plus the new baseline for either outcome.
  const SYNC = {
    day: {
      key: () => dayKeyFor(curDate()),
      setBase: (b) => { dayBaseline = b; },
      merge(fresh) {
        const f = fresh || {};
        const fc = pickStages(f);
        today = mergeStageCounts(dayBaseline, today, fc, STAGE_KEYS);
        offPlan = mergeAppendOnlyList(offPlan, f.offPlan, o => o.stage + ":" + o.jobId);
        notes = mergeAppendOnlyList(notes, f.notes, s => s);
        return { payload: { ...today, offPlan, notes }, savedBase: cloneJSON(today, {}), serverBase: cloneJSON(fc, {}) };
      },
    },
    wtd: {
      key: () => weekKeyFor(curDate()),
      setBase: (b) => { weekToDateBaseline = b; },
      merge(fresh) {
        weekToDate = mergeCounts(weekToDateBaseline, weekToDate, fresh || {});
        return { payload: weekToDate, savedBase: cloneJSON(weekToDate, {}), serverBase: cloneJSON(fresh, {}) };
      },
    },
    plan: {
      key: () => weekPlanKeyFor(curDate()),
      setBase: (b) => { weekPlanBaseline = b; },
      merge(fresh) {
        const p = parsePlan(fresh);
        weeklyTargets = mergeByDateStage(weekPlanBaseline.targets, weeklyTargets, p.targets, mergeLWW);
        weeklyRemoved = mergeByDateStage(weekPlanBaseline.removed, weeklyRemoved, p.removed, (b, m, f) => mergeSet3(b, m, f, x => x));
        weeklyExtra = mergeByDateStage(weekPlanBaseline.extra, weeklyExtra, p.extra, (b, m, f) => mergeSet3(b, m, f, x => x.jobId));
        weeklyFrozen = (weeklyFrozen !== weekPlanBaseline.frozen) ? weeklyFrozen : p.frozen;
        const payload = { targets: weeklyTargets, removed: weeklyRemoved, extra: weeklyExtra, frozen: weeklyFrozen };
        return { payload, savedBase: cloneJSON(payload, {}), serverBase: cloneJSON(p, {}) };
      },
    },
    drawers: {
      key: () => drawersKey,
      setBase: (b) => { drawerBaseline = b; },
      merge(fresh) {
        drawerBatches = mergeDrawerBatches(drawerBaseline, drawerBatches, fresh || []);
        return { payload: drawerBatches, savedBase: cloneJSON(drawerBatches, []), serverBase: cloneJSON(fresh, []) };
      },
    },
    // Sprayshop coat taps live in their own record (not the day record), so a
    // screen still running a build from before the Sprayshop tab can't drop
    // them when it re-saves the day record.
    spray: {
      key: () => sprayKeyFor(curDate()),
      setBase: (b) => { sprayBaseline = b; },
      merge(fresh) {
        const f = fresh || {};
        sprayCounts = mergeStageCounts(sprayBaseline, sprayCounts, f.counts, SPRAY_COUNTER_KEYS);
        sprayPicks = mergeAppendOnlyList(sprayPicks, f.picks, p => p.section + ":" + p.jobId);
        return { payload: { counts: sprayCounts, picks: sprayPicks }, savedBase: cloneJSON(sprayCounts, {}), serverBase: cloneJSON(f.counts, {}) };
      },
    },
    // Running total (all days) of drawers / spice racks lacquered per job,
    // so the Lacquer card knows what's left of Harry's batches. Additive,
    // like the tap counters. Not per-day: it never resets at midnight.
    lacquer: {
      key: () => lacquerKey,
      setBase: (b) => { lacquerBaseline = b; },
      merge(fresh) {
        lacquerDone = mergeStageCounts(lacquerBaseline, lacquerDone, fresh || {}, Object.keys(BATCH_KINDS));
        return { payload: lacquerDone, savedBase: cloneJSON(lacquerDone, {}), serverBase: cloneJSON(fresh, {}) };
      },
    },
  };
  const syncSig = () => JSON.stringify([today, weekToDate, offPlan, notes, weeklyTargets, weeklyRemoved, weeklyExtra, weeklyFrozen, drawerBatches, sprayCounts, sprayPicks, lacquerDone]);

  // Runs inside exclusive(). Returns the names that failed (read or write).
  async function syncKeys(names, save) {
    const before = syncSig();
    const failed = [];
    for (const name of names) {
      const h = SYNC[name];
      const k = h.key();
      // Saving: read, merge, write-if-unchanged; if another device got in
      // between, read again and re-merge (bounded) rather than overwrite it.
      for (let attempt = 0; attempt < 6; attempt++) {
        let read;
        try { read = await loadV(k); } catch (e) { failed.push(name); break; }
        const { payload, savedBase, serverBase } = h.merge(read.value);
        if (!save) { h.setBase(serverBase); break; }
        try {
          if (await saveV(k, payload, read)) { h.setBase(savedBase); break; }
          h.setBase(serverBase);                    // lost the race — go round again
          if (attempt === 5) failed.push(name);
        } catch (e) { h.setBase(serverBase); failed.push(name); break; }
      }
    }
    if (syncSig() !== before) renderAll(true);
    return failed;
  }

  function flushNow() {
    clearTimeout(flushTimer);
    return exclusive(async () => {
      if (!dirty.size) return;
      const names = [...dirty];
      dirty.clear();
      const failed = await syncKeys(names, true);
      if (failed.length) {
        failed.forEach(n => dirty.add(n));
        clearTimeout(retryTimer);
        retryTimer = setTimeout(flushNow, 3000);
      }
    });
  }
  // Re-read everything from the server and fold it into local state
  // (keeping any unsaved local edits on top). Safe to call at any time.
  function pullNow() {
    return exclusive(() => syncKeys(["day", "wtd", "plan", "drawers", "spray", "lacquer"], false));
  }
  function schedulePull(ms) {
    clearTimeout(pullTimer);
    pullTimer = setTimeout(pullNow, ms);
  }

  // The floor board's records live under "floor2:" now. The old "floor:"
  // names are left exactly as they were: any screen still running code from
  // before the sync rebuild keeps overwriting whole records from a stale
  // snapshot of the board (on 2026-10-13 a stale screen rewrote the day record
  // and week total with an old copy, wiping the CNC/bench counts and still
  // offering jobs Harry and Jon had already taken off the plan). Pointing the
  // new code at new names means a stale screen can only scribble on the
  // archive; its taps just won't show on the TV, which is how it gets noticed.
  const dayKeyFor = (d) => "floor2:" + iso(d);
  const weekKeyFor = (d) => "floor2:wtd:" + iso(mondayOf(d));
  // Harry/Jon's own weekly plan — a target cabinet count per job per stage
  // per day, keyed by the Monday of that week. Read as an override on top
  // of the auto-computed suggestion (see jobsAt below); never required —
  // an un-set job/day just keeps showing the auto number.
  const weekPlanKeyFor = (d) => "floor2:plan:" + iso(mondayOf(d));
  const drawersKey = "floor2:drawers";
  // Sprayshop tab: { counts: { counterKey: { jobId: n } }, picks: [{ section, jobId }] }
  const sprayKeyFor = (d) => "floor2:spray:" + iso(d);
  // { drawers: { jobKey: n }, spice: { jobKey: n } } — see SYNC.lacquer
  const lacquerKey = "floor2:lacquer";
  function mondayOf(d) {
    const m = new Date(d.getTime());
    const dow = m.getDay();
    m.setDate(m.getDate() + (dow === 0 ? -6 : 1 - dow));
    return m;
  }
  function prevWorkingDay(d) {
    let p = new Date(d.getTime());
    do { p = addDays(p, -1); } while (isWeekend(p) || holidaysSet.has(iso(p)));
    return p;
  }

  function dayLengthHours(d) { return d.getDay() === 5 ? FRIDAY_DAY_HOURS : FULL_DAY_HOURS; }
  function fractionOfDayElapsed(now) {
    const start = 7, breaks = [[10, 0.25], [13, 0.5], [15, 0.25]];
    const h = now.getHours() + now.getMinutes() / 60;
    if (h <= start) return 0;
    let worked = Math.min(h, now.getDay() === 5 ? 11 : 16.5) - start;
    breaks.forEach(([at, len]) => { if (h > at) worked -= Math.min(len, h - at); });
    return Math.max(0, Math.min(1, worked / dayLengthHours(now)));
  }

  let today = {}, yesterday = {}, weekToDate = {}, offPlan = [], notes = [], extraJobs = {}, selected = {};
  let drawerBatches = [], activeTab = "today";
  let showOldBatches = false;            // Drawers tab: "Show older" toggle (this screen only)
  // Baselines: the server's copy of each record as of our last sync — the
  // "base" side of the 3-way merges in the sync core above.
  let dayBaseline = {}, weekToDateBaseline = {}, drawerBaseline = [];
  // Sprayshop: today's coat taps, jobs picked into a section with "+ another
  // job", and yesterday's taps (for the recap).
  let sprayCounts = {}, sprayPicks = [], sprayBaseline = {}, ySpray = {};
  let lacquerDone = {}, lacquerBaseline = {};
  let weekPlanBaseline = { targets: {}, removed: {}, extra: {}, frozen: false };
  // The day this board's state belongs to. Saves are keyed off THIS, not
  // the wall clock, so a tap just after midnight (before rollover has run)
  // can't write the old day's counts into the new day's record.
  let currentDay = iso(new Date());
  const curDate = () => { const [y, m, d] = currentDay.split("-").map(Number); return new Date(y, m - 1, d, 12); };
  // Harry/Jon's own weekly plan, all keyed by date then stage:
  //   weeklyTargets: { [dateISO]: { [stageKey]: { [jobId]: count } } } — a saved count override
  //   weeklyRemoved: { [dateISO]: { [stageKey]: [jobId, ...] } } — auto-scheduled jobs they've hidden
  //     for that day (e.g. a job the schedule still lists but is actually already finished)
  //   weeklyExtra:   { [dateISO]: { [stageKey]: [{jobId,jobName,...}, ...] } } — jobs they've picked
  //     that the auto schedule didn't put there that day
  // This is the ONLY way to change which jobs appear — the schedule's own auto placement is just
  // the starting suggestion, never the final word, since it can drift from what's really on the floor.
  //   weeklyFrozen: once Harry/Jon touch the plan, the week is THEIRS: weeklyExtra holds every job
  //     on every day and the main schedule's suggestions are never mixed back in (they drift whenever
  //     the schedule is rearranged). Only the job NAMES (and colours) keep following the main schedule.
  let weeklyTargets = {}, weeklyRemoved = {}, weeklyExtra = {}, weeklyFrozen = false;

  function saveWeeklyPlan() { markDirty("plan"); }

  // Current name/colour of a job from the main schedule, so a renamed job
  // updates on the board; the saved copy is only the fallback (job deleted).
  function liveJob(ej) {
    const pools = [planRef.current.allJobs || []].concat(Object.keys(weekPlanRef.current).map(d => weekPlanRef.current[d].allJobs || []));
    for (const pool of pools) {
      const j = pool.find(x => x.jobId === ej.jobId);
      if (j) return { ...ej, jobName: j.jobName, colour: j.colour };   // mix stays: it's this day's batch, not the whole job
    }
    return ej;
  }

  // First edit to a week: copy what the board is showing for each remaining
  // day into the plan itself, so from here on it stands on its own. Past days
  // are left as recorded — today's schedule says nothing about what happened then.
  function freezeWeek() {
    if (weeklyFrozen) return;
    const monday = mondayOf(curDate());
    weeklyExtra = { ...weeklyExtra };
    for (let i = 0; i < 5; i++) {
      const dISO = iso(addDays(monday, i));
      if (dISO < currentDay) continue;
      const dayBrief = weekPlanRef.current[dISO] || { stages: {} };
      const day = { ...(weeklyExtra[dISO] || {}) };
      for (const s of FLOOR_STAGES) day[s.key] = stagePlanFor(dISO, s.key, dayBrief.stages[s.key] || []);
      weeklyExtra[dISO] = day;
    }
    weeklyFrozen = true;
  }

  function resetWeekPlan() {
    if (!window.confirm("Throw away this week's plan and go back to the main schedule's suggestions?")) return;
    weeklyTargets = {}; weeklyRemoved = {}; weeklyExtra = {}; weeklyFrozen = false;
    saveWeeklyPlan();
    renderAll();
  }

  // The real job list for a given day/stage: the auto suggestion, minus anything
  // Harry/Jon removed, plus anything they added — this is what every render
  // function should treat as "the plan," not the raw auto-scheduled list.
  // Once the week is frozen it is just their list, with live names.
  function stagePlanFor(dateISO, stageKey, autoJobs) {
    if (weeklyFrozen) return (((weeklyExtra[dateISO] || {})[stageKey]) || []).map(liveJob);
    const removed = ((weeklyRemoved[dateISO] || {})[stageKey]) || [];
    const extra = ((weeklyExtra[dateISO] || {})[stageKey]) || [];
    const kept = (autoJobs || []).filter(j => removed.indexOf(j.jobId) === -1);
    const extraFiltered = extra.filter(ej => kept.every(j => j.jobId !== ej.jobId));
    return kept.concat(extraFiltered);
  }

  // Every job's `planned` count for TODAY, with Harry/Jon's own weekly-plan
  // additions/removals/number (if they've set one for this job/stage/day) overriding the
  // auto-computed suggestion — everything downstream (targetFor, the chips,
  // yesterday's recap) reads `planned` off whatever this returns, so setting
  // the override here is enough to make it take everywhere at once.
  function jobsAt(stageKey) {
    const dISO = currentDay;
    // A frozen week is Harry's list alone; the schedule's own suggestion for
    // today is not consulted at all.
    const autoJobs = (weeklyFrozen ? [] : (planRef.current.stages[stageKey] || [])).concat(extraJobs[stageKey] || []);
    // "+ another job" picks live in offPlan (saved, shared); extraJobs is
    // only this device's session. Rebuild chips from offPlan so a job added
    // on one device (or before a reload) shows its chip everywhere, not
    // just a count in the stage total with no chip to explain it.
    offPlan.filter(o => o.stage === stageKey).forEach(o => {
      if (autoJobs.some(a => a.jobId === o.jobId)) return;
      const j = (planRef.current.allJobs || []).find(x => x.jobId === o.jobId);
      if (j) autoJobs.push(j);
    });
    let base = stagePlanFor(dISO, stageKey, autoJobs);
    // Frozen weeks ignore autoJobs above, so add the floor's own
    // "+ another job" picks back on top of Harry's list.
    if (weeklyFrozen) base = base.concat(autoJobs.filter(a => base.every(b => b.jobId !== a.jobId)));
    const overrides = (weeklyTargets[dISO] || {})[stageKey] || {};
    return base.map(j => (j.jobId in overrides) ? { ...j, planned: overrides[j.jobId] } : j);
  }
  // Spray is counted on the Sprayshop tab: its number is the cabinet
  // equivalent of the coat taps, plus any taps made on the old Spray +1
  // button earlier the same day.
  function countAt(stageKey, jobId) {
    const n = (today[stageKey] && today[stageKey][jobId]) || 0;
    return stageKey === "spray" ? n + sprayEquivalent(sprayCounts, jobId) : n;
  }
  function totalAt(stageKey) {
    const m = today[stageKey] || {};
    const n = Object.keys(m).reduce((a, k) => a + m[k], 0);
    return stageKey === "spray" ? n + sprayEquivalent(sprayCounts) + batchEquivalent(currentDay) : n;
  }
  function isOffPlan(stageKey, jobId) {
    return offPlan.some(o => o.stage === stageKey && o.jobId === jobId);
  }
  function targetFor(jobs) {
    if (!jobs || !jobs.length) return 0;
    return jobs.reduce((a, j) => a + (j.planned || 0), 0);
  }
  function paddableCount(job) {
    return PADDED_STYLES.reduce((n, s) => n + ((job.mix && job.mix[s]) || 0), 0);
  }
  function styleSummary(jobs) {
    if (!jobs || !jobs.length) return "nothing booked";
    return jobs.map(j => Math.round(j.planned) + " " + j.jobName.split(" ")[0] + " b" + j.batch).join(", ");
  }

  const $ = (id) => root.querySelector("#" + id);

  function renderDate() {
    const d = new Date();
    $("dateline").textContent = d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
    // The bundle's own hash: every screen should show the same one, so a
    // screen showing a different (or no) tag is running old code.
    const bundle = Array.from(document.scripts).map(sc => sc.src).find(u => /\/assets\/index-/.test(u)) || "";
    const build = bundle.split("/").pop().replace(/^index-|\.js$/g, "");
    $("weekline").textContent = "week commencing " + mondayOf(d).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + (build ? "  ·  build " + build : "");
  }

  function renderPipe() {
    $("pipe").innerHTML = FLOOR_STAGES.map(s => {
      const jobs = jobsAt(s.key), t = targetFor(jobs);
      return `
      <div class="pipe-seg">
        <div class="pipe-name">${s.name}</div>
        <div class="pipe-cap">${Math.round(t)} <span>a day</span></div>
        <div class="pipe-style">${styleSummary(jobs)}</div>
      </div>`;
    }).join("");
  }

  function renderWeek() {
    const reasmTarget = targetFor(jobsAt("reasm"));
    const WEEK_DAYS = 4 + (FRIDAY_DAY_HOURS / FULL_DAY_HOURS);
    const expectedWeek = Math.round(reasmTarget * WEEK_DAYS);
    const d = new Date();
    const dowIdx = d.getDay() === 0 ? 5 : Math.min(5, d.getDay());
    const daysSoFar = (dowIdx >= 5 ? 4 + (FRIDAY_DAY_HOURS / FULL_DAY_HOURS) * fractionOfDayElapsed(d)
                                   : (dowIdx - 1) + fractionOfDayElapsed(d));
    const paceNow = Math.round(reasmTarget * daysSoFar);
    // weekToDate already includes today's taps (bump() adds every tap to
    // both), so adding totalAt("reasm") here counted today twice.
    const actual = weekToDate.reasm || 0;
    const behind = actual < paceNow;
    $("weekstrip").innerHTML = `
      <div class="wk" style="flex:1">
        <div class="wk-num">${expectedWeek}</div>
        <div class="wk-lbl">cabinets expected through re-assembly this week</div>
        <div class="wk-note">4 full days plus Friday morning, at the styles booked in</div>
      </div>
      <div class="wk ${behind ? "behind" : ""}" style="width:230px">
        <div class="wk-num">${actual} <span style="font-size:15px;color:var(--ink3);font-weight:400">of ${paceNow}</span></div>
        <div class="wk-lbl">week to date</div>
        <div class="wk-note">${behind ? (paceNow - actual) + " behind pace" : "running to pace"}</div>
      </div>`;
  }

  function renderStages() {
    const now = new Date(), f = fractionOfDayElapsed(now);
    const waitingOf = (kind) => drawerBatches.filter(b => !b.done && isCurrentEntry(b)).reduce((a, b) => a + entryCounts(b)[kind], 0);
    const drawersWaiting = waitingOf("drawers"), spiceWaiting = waitingOf("spice");
    const waitingText = [
      drawersWaiting ? drawersWaiting + " " + (drawersWaiting === 1 ? "drawer box" : "drawer boxes") : "",
      spiceWaiting ? spiceWaiting + " " + (spiceWaiting === 1 ? "spice rack" : "spice racks") : "",
    ].filter(Boolean).join(", ");
    $("stages").innerHTML = FLOOR_STAGES.map(s => {
      const jobs = jobsAt(s.key);
      const t = targetFor(jobs);
      const done = totalAt(s.key);
      const due = t * f;
      const hit = t > 0 && done >= t;
      const late = !hit && done < due - 1;
      const pct = t > 0 ? Math.min(100, Math.round(done / t * 100)) : 0;
      // Re-pick if the selected job is no longer in this stage's list (plan
      // changed, or it was removed in the weekly plan) — otherwise taps
      // went to a job with no chip.
      if (jobs.length && !jobs.some(j => j.jobId === selected[s.key])) selected[s.key] = jobs[0].jobId;
      if (!jobs.length) delete selected[s.key];
      // Spray is counted on the Sprayshop tab, so its card only shows the
      // total: chips are labels, not buttons, and there's no +1 / −.
      const isSpray = s.key === "spray";
      // Also show any job the sprayshop counted coats for that isn't on
      // today's Spray plan, so every part of the total has a chip.
      const chipJobs = !isSpray ? jobs : jobs.concat(
        [...new Set(SPRAY_COUNTER_KEYS.flatMap(k => Object.keys(sprayCounts[k] || {})))]
          .filter(id => jobs.every(j => j.jobId !== id) && sprayEquivalent(sprayCounts, id) > 0)
          .map(id => lacquerJob(id)))
        // Harry's batches aren't tied to a job, so they get one chip of their own.
        .concat(batchEquivalent(currentDay) > 0 ? [{ batchesChip: true, n: batchEquivalent(currentDay) }] : []);
      const chips = chipJobs.map(j => {
        if (j.batchesChip) return `<span class="chip" style="cursor:default">
          Lacquered batches <span class="chip-n">${fmtCabs(j.n)}</span>
        </span>`;
        const n = countAt(s.key, j.jobId);
        const sel = selected[s.key] === j.jobId;
        const cap = s.key === "pad" ? paddableCount(j) : null;
        if (isSpray) return `<span class="chip" style="cursor:default">
          <span class="swatch" style="background:${(j.colour && j.colour.hex) || "#c9a961"}"></span>
          ${j.batch ? j.batch + " · " : ""}${escapeHtml(j.jobName)}
          ${n ? `<span class="chip-n">${fmtCabs(n)}</span>` : ""}
        </span>`;
        return `<button class="chip ${isOffPlan(s.key, j.jobId) ? "offplan" : ""}"
          data-stage="${s.key}" data-job="${j.jobId}" aria-pressed="${sel}"
          aria-label="Select ${j.jobName} at ${s.name}">
          <span class="swatch" style="background:${(j.colour && j.colour.hex) || "#c9a961"}"></span>
          ${j.batch} · ${j.jobName}${cap !== null ? ` <span style="color:var(--ink3)">(${Math.round(cap)} painted)</span>` : ""}
          ${n ? `<span class="chip-n">${n}</span>` : ""}
        </button>`;
      }).join("");
      return `
      <div class="card ${hit ? "done" : ""} ${late ? "behind" : ""}">
        <div class="card-head">
          <div class="card-name">${s.name}</div>
          <div class="card-tgt">target ${Math.round(t)}</div>
        </div>
        <div class="chips">
          ${chips}
          ${isSpray ? "" : (() => {
            const addOptions = availableJobsForStage(s.key);
            return `<select class="chip chip-add" data-add="${s.key}" aria-label="Add another job to ${s.name}" ${addOptions.length ? "" : "disabled"}>
              <option value="">+ another job</option>
              ${addOptions.map(j => `<option value="${j.jobId}">${escapeHtml(j.jobName)}</option>`).join("")}
            </select>`;
          })()}
        </div>
        ${late ? `<div class="behind-pill">${Math.round(due - done)} behind</div>` : ""}
        ${s.key === "prep" && waitingText ? `<div class="behind-pill">${waitingText} waiting</div>` : ""}
        ${hit ? `<div class="done-pill">target met</div>` : ""}
        <div class="count-row">
          <div class="count">${fmtCabs(done)}</div>
          <div class="of">of ${Math.round(t)}</div>
        </div>
        <div class="bar">
          <div class="bar-fill ${late ? "late" : ""} ${done > t ? "over" : ""}" style="width:${pct}%"></div>
          <div class="pace" style="left:${(f * 100).toFixed(1)}%" title="where you should be by now"></div>
        </div>
        ${isSpray ? `
        <div class="spray-break">${sprayBreakdown() || "No coats counted yet today."}</div>
        <button class="tabjump" data-tab="sprayshop">Count coats on the Sprayshop tab →</button>` : `
        ${selected[s.key] ? "" : `<div class="behind-pill">Nothing booked here — pick a job with “+ another job” to start counting</div>`}
        <div class="btns">
          <button class="plus" data-k="${s.key}" data-d="1" ${selected[s.key] ? "" : "disabled"} aria-label="Add one cabinet at ${s.name}">+1</button>
          <button class="minus" data-k="${s.key}" data-d="-1" ${selected[s.key] ? "" : "disabled"} aria-label="Remove one cabinet at ${s.name}">−</button>
        </div>`}
      </div>`;
    }).join("");
  }

  // "This week" tab: Monday-Friday x department grid. Each cell starts from
  // whichever job(s) the main schedule has queued there that day (pulled from
  // weekPlanRef, the same auto-computed data "Today" uses, just for every day
  // this week instead of only today) — but that's only ever the SUGGESTION.
  // Harry/Jon can remove a job that's wrong (e.g. the schedule still lists it
  // but it's actually already finished) and add any other active job instead,
  // via stagePlanFor(); the number next to each is editable the same as before.
  function renderWeekPlan(fromSync) {
    // A background sync must not rebuild the grid while someone is typing a
    // target or has a dropdown open — replacing the element throws away what
    // they were entering before its change event ever fires. (Their own
    // edits still re-render immediately; this only skips sync-driven ones.)
    const ae = document.activeElement;
    if (fromSync && ae && $("weekplan").contains(ae) && ae.matches("input,select")) return;
    const monday = mondayOf(new Date());
    const days = [0, 1, 2, 3, 4].map(i => addDays(monday, i));
    $("wp-status").innerHTML = weeklyFrozen
      ? `<span>Locked: this is Harry &amp; Jon's plan — the main schedule can't change it. Names still follow the main schedule.</span> <button data-wp-reset="1">Reset to schedule</button>`
      : `<span>Not set yet: showing the main schedule's suggestion, which can change. Edit anything below to lock the week in.</span>`;
    $("weekplan").innerHTML = days.map(d => {
      const dISO = iso(d);
      const dayBrief = weekPlanRef.current[dISO] || { stages: {}, allJobs: [] };
      const dayLabel = d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short" });
      const stageBlocks = FLOOR_STAGES.map(s => {
        const jobs = stagePlanFor(dISO, s.key, dayBrief.stages[s.key] || []);
        const rows = jobs.map(j => {
          const saved = ((weeklyTargets[dISO] || {})[s.key] || {})[j.jobId];
          const value = saved != null ? saved : Math.round(j.planned);
          return `
          <div class="wp-row">
            <span class="wp-job">${escapeHtml(j.jobName)}</span>
            <input class="wp-input" type="number" min="0" inputmode="numeric"
              data-wp-date="${dISO}" data-wp-stage="${s.key}" data-wp-job="${j.jobId}"
              value="${value}" aria-label="${s.name} target for ${escapeHtml(j.jobName)} on ${dayLabel}" />
            <button class="wp-remove" data-wp-remove-date="${dISO}" data-wp-remove-stage="${s.key}" data-wp-remove-job="${j.jobId}"
              aria-label="Remove ${escapeHtml(j.jobName)} from ${s.name} on ${dayLabel}">&times;</button>
          </div>`;
        }).join("");
        const addOptions = availableJobsForWeekPlan(dISO, s.key);
        return `
        <div class="wp-stage">
          <div class="wp-stage-name">${s.name}</div>
          ${rows || `<div class="wp-empty">Nothing booked</div>`}
          <select class="wp-add" data-wp-add-date="${dISO}" data-wp-add-stage="${s.key}"
            aria-label="Add a job to ${s.name} on ${dayLabel}" ${addOptions.length ? "" : "disabled"}>
            <option value="">+ add job</option>
            ${addOptions.map(j => `<option value="${j.jobId}">${escapeHtml(j.jobName)}</option>`).join("")}
          </select>
        </div>`;
      }).join("");
      return `
      <div class="wp-day">
        <div class="wp-day-name serif">${dayLabel}</div>
        ${stageBlocks}
      </div>`;
    }).join("");
  }

  // Every active job from the main schedule not already sitting in this
  // stage/day's list — the dropdown's options, and what a picked jobId is
  // validated against.
  function availableJobsForWeekPlan(dateISO, stageKey) {
    const dayBrief = weekPlanRef.current[dateISO] || { stages: {}, allJobs: [] };
    const already = stagePlanFor(dateISO, stageKey, dayBrief.stages[stageKey] || []).map(j => j.jobId);
    return (dayBrief.allJobs || []).filter(j => already.indexOf(j.jobId) === -1);
  }

  function addJobToWeekPlan(dateISO, stageKey, jobId) {
    const job = availableJobsForWeekPlan(dateISO, stageKey).find(j => j.jobId === jobId);
    if (!job) return;
    freezeWeek();
    weeklyExtra = { ...weeklyExtra };
    weeklyExtra[dateISO] = { ...(weeklyExtra[dateISO] || {}) };
    weeklyExtra[dateISO][stageKey] = (weeklyExtra[dateISO][stageKey] || []).concat(job);
    saveWeeklyPlan();
    renderAll();
  }

  function removeJobFromWeekPlan(dateISO, stageKey, jobId) {
    freezeWeek();
    const isExtra = ((weeklyExtra[dateISO] || {})[stageKey] || []).some(j => j.jobId === jobId);
    if (isExtra) {
      weeklyExtra = { ...weeklyExtra };
      weeklyExtra[dateISO] = { ...(weeklyExtra[dateISO] || {}) };
      weeklyExtra[dateISO][stageKey] = weeklyExtra[dateISO][stageKey].filter(j => j.jobId !== jobId);
    } else {
      weeklyRemoved = { ...weeklyRemoved };
      weeklyRemoved[dateISO] = { ...(weeklyRemoved[dateISO] || {}) };
      const list = weeklyRemoved[dateISO][stageKey] || [];
      weeklyRemoved[dateISO][stageKey] = list.indexOf(jobId) === -1 ? list.concat(jobId) : list;
    }
    // Drop any saved number override too — nothing left to override.
    if ((weeklyTargets[dateISO] || {})[stageKey] && jobId in weeklyTargets[dateISO][stageKey]) {
      weeklyTargets = { ...weeklyTargets };
      weeklyTargets[dateISO] = { ...weeklyTargets[dateISO] };
      weeklyTargets[dateISO][stageKey] = { ...weeklyTargets[dateISO][stageKey] };
      delete weeklyTargets[dateISO][stageKey][jobId];
    }
    saveWeeklyPlan();
    renderAll();
  }

  function setWeeklyTarget(dateISO, stageKey, jobId, rawValue) {
    const n = parseInt(rawValue, 10);
    const clamped = isNaN(n) || n < 0 ? 0 : n;
    freezeWeek();
    weeklyTargets = { ...weeklyTargets };
    weeklyTargets[dateISO] = { ...(weeklyTargets[dateISO] || {}) };
    weeklyTargets[dateISO][stageKey] = { ...(weeklyTargets[dateISO][stageKey] || {}), [jobId]: clamped };
    saveWeeklyPlan();
    // Today's live targets (Today tab) read jobsAt(), which applies this
    // same weeklyTargets map — re-render everything so a same-day edit
    // shows up immediately, not just next reload.
    renderAll();
  }

  function renderYesterday() {
    $("yesterday").innerHTML = FLOOR_STAGES.map(s => {
      const m = yesterday[s.key];
      const yDay = iso(prevWorkingDay(curDate()));
      const yCoats = s.key === "spray" && (SPRAY_COUNTER_KEYS.some(k => ySpray[k]) || batchesLacqueredOn(yDay).length > 0);
      if (!m && !yCoats) return `<div class="yrow"><div>${s.name}</div><div class="ynum"><span class="ytgt">not recorded</span></div></div>`;
      const a = Object.keys(m || {}).reduce((x, k) => x + m[k], 0) + (s.key === "spray" ? sprayEquivalent(ySpray) + batchEquivalent(yDay) : 0);
      const t = targetFor(jobsAt(s.key));
      const hit = a >= t;
      return `
      <div class="yrow">
        <div>${s.name}</div>
        <div class="ynum">
          <span class="yactual">${fmtCabs(a)}</span>
          <span class="ytgt">/ ${Math.round(t)}</span>
          <span class="pill ${hit ? "hit" : "miss"}">${hit ? "HIT" : Math.round(t - a) + " SHORT"}</span>
        </div>
      </div>`;
    }).join("");
  }

  function renderNotice() {
    $("notice").textContent = store
      ? "Counts save to the shared schedule, so the office sees them straight away. Install dates are never changed by this board."
      : "Not connected to the schedule, so counts will clear when this page reloads.";
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function renderNotes() {
    $("notes-list").innerHTML = notes.length
      ? notes.map(n => `<div class="note-item">${escapeHtml(n)}</div>`).join("")
      : `<div class="note-empty">Nothing logged today.</div>`;
  }

  function addNote() {
    const input = $("note-input");
    const text = (input.value || "").trim();
    if (!text) return;
    notes = [...notes, text];
    input.value = "";
    renderNotes();
    markDirty("day");
  }

  function renderDrawers() {
    // Harry's job picker: every job on the schedule. Rebuilt each render (job
    // names follow the main schedule) but keeps whatever he'd picked.
    const pick = $("batch-job"), was = pick.value;
    const jobs = planRef.current.allJobs || [];
    pick.innerHTML = `<option value="">Pick a job…</option>` +
      jobs.map(j => `<option value="${j.jobId}">${escapeHtml(j.jobName)}</option>`).join("");
    if (jobs.some(j => j.jobId === was)) pick.value = was;
    const sortDone = (list) => [...list].sort((a, b) => (a.done === b.done ? 0 : a.done ? 1 : -1));
    const current = sortDone(drawerBatches.filter(isCurrentEntry));
    const older = drawerBatches.filter(b => !isCurrentEntry(b)).reverse();   // newest first
    const item = (b) => {
      const key = batchJobKey(b);
      const progress = isCurrentEntry(b) ? Object.keys(BATCH_KINDS)
        .map(k => lacquerProgress(key, k)).filter(p => p.total).map(p => p.done + " of " + p.total).join(", ") : "";
      return `
        <div class="batch-item ${b.done ? "done" : ""}">
          <div>
            <div class="batch-label">${escapeHtml(lacquerJob(key).jobName)}</div>
            <div class="batch-count">${batchCountText(b)}${progress ? " · lacquered " + progress : ""}</div>
          </div>
          <div class="batch-toggle">
            <button class="no" data-batch="${b.id}" data-done="0" aria-pressed="${!b.done}">No</button>
            <button class="yes" data-batch="${b.id}" data-done="1" aria-pressed="${b.done}">Yes</button>
          </div>
        </div>`;
    };
    $("drawer-list").innerHTML =
      (current.length ? current.map(item).join("") : `<div class="batch-empty">No jobs waiting. Pick a job above to add one.</div>`) +
      (older.length ? `
        <button class="wp-add" data-oldbatches="1" style="margin-top:6px">${showOldBatches ? "Hide" : "Show"} older and finished (${older.length})</button>
        ${showOldBatches ? `<div style="opacity:.75;margin-top:8px">${older.map(item).join("")}</div>` : ""}` : "");
  }

  // Shown on the Drawers list, the Lacquer card and the Bench prep note:
  // entries Harry made by picking a job that still have drawers or spice
  // racks to lacquer. Batches typed in before the job picker (no jobId) are
  // past projects, and a job with everything lacquered is finished; both
  // sit under "Show older and finished".
  function isCurrentEntry(b) {
    if (!b.jobId) return false;
    return Object.keys(BATCH_KINDS).some(k => lacquerProgress(batchJobKey(b), k).left > 0);
  }

  // One entry per job: the project's drawer and spice-rack totals. Entering
  // a job that's already listed changes its totals rather than adding a
  // second line.
  function addDrawerBatch() {
    const job = jobById($("batch-job").value);
    const num = (id) => { const n = parseInt($(id).value, 10); return isNaN(n) || n < 0 ? 0 : n; };
    const drawers = num("batch-drawers"), spice = num("batch-spice");
    if (!job || (!drawers && !spice)) return;
    const existing = drawerBatches.find(b => b.jobId === job.jobId && (b.drawers != null || b.spice != null));
    drawerBatches = existing
      ? drawerBatches.map(b => (b === existing ? { ...b, label: job.jobName, drawers, spice } : b))
      : [...drawerBatches, { id: Date.now() + "-" + Math.random().toString(36).slice(2),
          jobId: job.jobId, label: job.jobName, drawers, spice, done: false }];
    $("batch-job").value = ""; $("batch-drawers").value = ""; $("batch-spice").value = "";
    renderAll();
    markDirty("drawers");
  }

  function setDrawerBatchDone(id, done) {
    drawerBatches = drawerBatches.map(b => (b.id !== id ? b : { ...b, done }));
    renderAll();
    markDirty("drawers");
  }

  // Batches marked whole with the brief "Lacquered" button (see BATCH_KINDS).
  const batchesLacqueredOn = (dayISO) => drawerBatches.filter(b => b.lacqueredOn === dayISO);
  const batchEquivalent = (dayISO) => batchesLacqueredOn(dayISO).reduce((a, b) => a + b.count * batchWeight(b), 0);
  // Drawers or spice racks lacquered today, all jobs: taps, plus any batch
  // marked whole today.
  function lacquerUnits(counterKey) {
    return sprayUnits(sprayCounts, counterKey) + batchesLacqueredOn(currentDay)
      .filter(b => BATCH_KINDS[batchKind(b)].counter === counterKey)
      .reduce((a, b) => a + b.count, 0);
  }
  // One job's lacquer progress for a kind: the total Harry entered, and how
  // many are done so far (taps on any day, plus batches marked whole).
  function lacquerProgress(jobKey, kind) {
    const mine = drawerBatches.filter(b => batchJobKey(b) === jobKey);
    const total = mine.reduce((a, b) => a + entryCounts(b)[kind], 0);
    const done = ((lacquerDone[kind] || {})[jobKey] || 0) + mine.filter(b => b.lacqueredOn).reduce((a, b) => a + entryCounts(b)[kind], 0);
    return { total, done, left: Math.max(0, total - done) };
  }
  // Job-like record for a batch's job key: the live job, or (for batches
  // logged before Harry picked jobs) the typed label.
  function lacquerJob(jobKey) {
    const live = jobById(jobKey);
    if (live) return live;
    const b = drawerBatches.find(x => batchJobKey(x) === jobKey);
    return { jobId: jobKey, jobName: (b && b.label) || "(job no longer on the schedule)", batch: "", colour: null };
  }

  // ---- Sprayshop tab ----------------------------------------------------
  const spSel = (secKey) => "sp:" + secKey;   // key in `selected` for a section
  function jobById(jobId) {
    return (planRef.current.allJobs || []).find(j => j.jobId === jobId) || null;
  }
  // Jobs shown in a section: today's Spray jobs, plus any picked into this
  // section with "+ another job", plus any already tapped here today (a job
  // primed yesterday can be top-coated today without being on today's plan).
  // Lacquer also lists every job Harry has entered drawers or spice racks
  // for that still has some to do — first, as that's mostly what lacquer is.
  function sprayJobs(sec) {
    const out = [];
    const add = (j) => { if (j && !out.some(o => o.jobId === j.jobId)) out.push(j); };
    if (sec.key === "lacquer") {
      [...new Set(drawerBatches.filter(isCurrentEntry).map(batchJobKey))]
        .filter(k => Object.keys(BATCH_KINDS).some(kind => lacquerProgress(k, kind).left > 0))
        .forEach(k => add(lacquerJob(k)));
    }
    jobsAt("spray").forEach(add);
    sprayPicks.filter(p => p.section === sec.key).forEach(p => add(jobById(p.jobId)));
    sec.counters.forEach(c => Object.keys(sprayCounts[c.key] || {}).forEach(id => {
      if (sprayCounts[c.key][id] > 0) add(lacquerJob(id));
    }));
    return out;
  }
  function availableJobsForSpray(sec) {
    const taken = sprayJobs(sec).map(j => j.jobId);
    return (planRef.current.allJobs || []).filter(j => taken.indexOf(j.jobId) === -1);
  }
  function addJobToSpraySection(secKey, jobId) {
    const sec = SPRAY_SECTIONS.find(s => s.key === secKey);
    if (!sec || !availableJobsForSpray(sec).some(j => j.jobId === jobId)) return;
    sprayPicks = [...sprayPicks, { section: secKey, jobId }];
    selected[spSel(secKey)] = jobId;
    renderAll();
    markDirty("spray");
  }
  function sprayBump(counterKey, secKey, delta) {
    const jobId = selected[spSel(secKey)];
    const counter = SPRAY_COUNTERS.find(c => c.key === counterKey);
    if (!jobId || !counter) return;
    const before = sprayUnits(sprayCounts, counterKey, jobId);
    const after = Math.max(0, before + delta);
    if (after === before) return;
    // Drawers / spice racks draw down the totals Harry entered for the job:
    // no more than he logged, and the running total moves with today's taps.
    if (counter.batch) {
      if (delta > 0 && lacquerProgress(jobId, counter.batch).left <= 0) return;
      const m = lacquerDone[counter.batch] || {};
      lacquerDone = { ...lacquerDone, [counter.batch]: { ...m, [jobId]: Math.max(0, (m[jobId] || 0) + (after - before)) } };
      markDirty("lacquer");
    }
    sprayCounts = { ...sprayCounts, [counterKey]: { ...(sprayCounts[counterKey] || {}), [jobId]: after } };
    renderAll();
    markDirty("spray");
  }
  // One line for the Spray card on "Today": what's been tapped so far.
  function sprayBreakdown() {
    return SPRAY_SECTIONS.map(sec => {
      const parts = sec.counters
        .map(c => ({ c, n: sec.key === "lacquer" ? lacquerUnits(c.key) : sprayUnits(sprayCounts, c.key) }))
        .filter(x => x.n > 0)
        .map(x => sec.counters.length > 1 ? x.n + " " + (x.n === 1 ? x.c.unit : x.c.units) : String(x.n));
      return parts.length ? escapeHtml(sec.name) + " " + parts.join(", ") : "";
    }).filter(Boolean).join(" · ");
  }

  // "12 drawers, 2 spice racks left" for a job on the Lacquer card.
  function lacquerLeftText(jobKey) {
    return SPRAY_COUNTERS.filter(c => c.batch).map(c => {
      const left = lacquerProgress(jobKey, c.batch).left;
      return left ? left + " " + (left === 1 ? c.unit : c.units) : "";
    }).filter(Boolean).join(", ");
  }

  function renderSprayshop(fromSync) {
    // Same guard as the week plan: a background sync mustn't rebuild the
    // cards while someone has a "+ another job" dropdown open.
    const ae = document.activeElement;
    if (fromSync && ae && $("panel-sprayshop").contains(ae) && ae.matches("select")) return;
    const u = (k) => lacquerUnits(k);   // taps today, plus lacquered batches for the drawer/spice counters
    const part = (keys) => SPRAY_COUNTERS.filter(c => keys.indexOf(c.key) !== -1).reduce((a, c) => a + u(c.key) * c.weight, 0);
    const w = (k) => fmtWeight(SPRAY_COUNTERS.find(c => c.key === k).weight);
    const total = totalAt("spray");
    const legacy = total - sprayEquivalent(sprayCounts) - batchEquivalent(currentDay);
    const t = targetFor(jobsAt("spray"));
    $("sp-summary").innerHTML = `
      <div>
        <div class="sp-total">${fmtCabs(total)} <span>of ${Math.round(t)} cabinets</span></div>
        <div class="sp-sub">sprayed today · this is the Spray number on Today</div>
      </div>
      <div class="sp-eq">
        Painted: (primer <b>${u("primer")}</b> + mid <b>${u("mid")}</b> + top <b>${u("top")}</b>) × ${w("primer")} = <b>${fmtCabs(part(["primer", "mid", "top"]))}</b><br>
        Rubio: (doors &amp; frames <b>${u("rubio_df")}</b> + internals <b>${u("rubio_int")}</b>) × ${w("rubio_df")} = <b>${fmtCabs(part(["rubio_df", "rubio_int"]))}</b><br>
        Lacquer: cabinets <b>${u("lq_cab")}</b> + drawers <b>${u("lq_drawer")}</b> × ${w("lq_drawer")} + spice racks <b>${u("lq_spice")}</b> × ${w("lq_spice")} = <b>${fmtCabs(part(["lq_cab", "lq_drawer", "lq_spice"]))}</b>
        ${legacy > 0 ? `<br>Counted on the old Spray +1 button today: <b>${fmtCabs(legacy)}</b>` : ""}
      </div>`;
    $("sprayshop").innerHTML = SPRAY_SECTIONS.map(sec => {
      const key = spSel(sec.key);
      const jobs = sprayJobs(sec);
      if (jobs.length && !jobs.some(j => j.jobId === selected[key])) selected[key] = jobs[0].jobId;
      if (!jobs.length) delete selected[key];
      const sel = selected[key];
      const chips = jobs.map(j => {
        const n = sec.counters.reduce((a, c) => a + sprayUnits(sprayCounts, c.key, j.jobId), 0);
        const left = sec.key === "lacquer" ? lacquerLeftText(j.jobId) : "";
        return `<button class="chip" data-stage="${key}" data-job="${j.jobId}" aria-pressed="${sel === j.jobId}"
          aria-label="Select ${escapeHtml(j.jobName)} for ${escapeHtml(sec.name)}">
          <span class="swatch" style="background:${(j.colour && j.colour.hex) || "#c9a961"}"></span>
          ${j.batch ? j.batch + " · " : ""}${escapeHtml(j.jobName)}
          ${left ? `<span style="color:var(--ink3)">· ${left} left</span>` : ""}
          ${n ? `<span class="chip-n">${n}</span>` : ""}
        </button>`;
      }).join("");
      const addOptions = availableJobsForSpray(sec);
      const rows = sec.counters.map(c => {
        const mine = sel ? sprayUnits(sprayCounts, c.key, sel) : 0;
        const all = sprayUnits(sprayCounts, c.key);
        // Drawers / spice racks: this job's taps today, and how far through
        // the totals Harry entered it is. +1 stops when there are none left.
        if (c.batch) {
          const p = sel ? lacquerProgress(sel, c.batch) : { total: 0, done: 0, left: 0 };
          const label = !sel ? `<b>0</b> ${c.units}`
            : (p.total || mine) ? `<b>${mine}</b> ${mine === 1 ? c.unit : c.units} today <span style="color:var(--ink3)">· ${p.done} of ${p.total} done</span>`
            : `<span style="color:var(--ink3)">No ${c.units} entered for this job</span>`;
          return `
        <div class="sp-row">
          <div class="sp-row-label">${label}</div>
          <button class="plus" data-sp="${c.key}" data-sec="${sec.key}" data-d="1" ${sel && p.left > 0 ? "" : "disabled"} aria-label="Add one ${c.unit} to ${escapeHtml(sec.name)}">+1</button>
          <button class="minus" data-sp="${c.key}" data-sec="${sec.key}" data-d="-1" ${sel && mine > 0 ? "" : "disabled"} aria-label="Remove one ${c.unit} from ${escapeHtml(sec.name)}">−</button>
        </div>`;
        }
        return `
        <div class="sp-row">
          <div class="sp-row-label"><b>${all}</b> ${all === 1 ? c.unit : c.units}${sel && mine !== all ? ` <span style="color:var(--ink3)">(${mine} this job)</span>` : ""}</div>
          <button class="plus" data-sp="${c.key}" data-sec="${sec.key}" data-d="1" ${sel ? "" : "disabled"} aria-label="Add one ${c.unit} to ${escapeHtml(sec.name)}">+1</button>
          <button class="minus" data-sp="${c.key}" data-sec="${sec.key}" data-d="-1" ${sel && mine > 0 ? "" : "disabled"} aria-label="Remove one ${c.unit} from ${escapeHtml(sec.name)}">−</button>
        </div>`;
      }).join("");
      return `
      <div class="card">
        <div class="card-head"><div class="card-name">${escapeHtml(sec.name)}</div></div>
        <div class="sp-sub">${escapeHtml(sec.sub)}</div>
        <div class="chips">
          ${chips}
          <select class="chip chip-add sp-add" data-sp-add="${sec.key}" aria-label="Add another job to ${escapeHtml(sec.name)}" ${addOptions.length ? "" : "disabled"}>
            <option value="">+ another job</option>
            ${addOptions.map(j => `<option value="${j.jobId}">${escapeHtml(j.jobName)}</option>`).join("")}
          </select>
        </div>
        ${sel ? "" : `<div class="behind-pill">No spray jobs today — pick one with “+ another job”</div>`}
        ${rows}
      </div>`;
    }).join("");
    $("sp-rates").textContent = `Lacquer: a drawer takes about ${LACQUER_MINUTES.drawer} minutes hands-on for both coats (spray, sand, spray) against about ${Math.round(SPRAY_MINUTES_PER_CABINET)} minutes for a cabinet, so it counts as ${w("lq_drawer")} of a cabinet. A spice rack takes about ${LACQUER_MINUTES.spiceRack} minutes, so it counts as ${w("lq_spice")}. Tell the office if these are off.`;
  }

  function setTab(tab) {
    activeTab = tab;
    $("panel-sprayshop").style.display = tab === "sprayshop" ? "" : "none";
    $("tab-sprayshop").setAttribute("aria-selected", tab === "sprayshop" ? "true" : "false");
    $("panel-today").style.display = tab === "today" ? "" : "none";
    $("panel-drawers").style.display = tab === "drawers" ? "" : "none";
    $("panel-weekplan").style.display = tab === "weekplan" ? "" : "none";
    $("tab-today").setAttribute("aria-selected", tab === "today" ? "true" : "false");
    $("tab-drawers").setAttribute("aria-selected", tab === "drawers" ? "true" : "false");
    $("tab-weekplan").setAttribute("aria-selected", tab === "weekplan" ? "true" : "false");
  }

  function renderAll(fromSync) { renderPipe(); renderWeek(); renderStages(); renderYesterday(); renderNotes(); renderDrawers(); renderWeekPlan(fromSync); renderSprayshop(fromSync); }

  function bump(stageKey, delta) {
    const jobId = selected[stageKey];
    if (!jobId) return;
    today[stageKey] = today[stageKey] || {};
    const before = today[stageKey][jobId] || 0;
    const after = Math.max(0, before + delta);
    const applied = after - before;       // a minus at 0 changes nothing, here or in the week total
    if (!applied) return;
    today[stageKey][jobId] = after;
    weekToDate = { ...weekToDate, [stageKey]: Math.max(0, (weekToDate[stageKey] || 0) + applied) };
    renderAll();
    markDirty("day");
    markDirty("wtd");
  }

  function availableJobsForStage(stageKey) {
    const taken = jobsAt(stageKey).map(j => j.jobId);
    return (planRef.current.allJobs || []).filter(j => taken.indexOf(j.jobId) === -1);
  }

  function addJobToStage(stageKey, jobId) {
    const job = availableJobsForStage(stageKey).find(j => j.jobId === jobId);
    if (!job) return;
    extraJobs[stageKey] = (extraJobs[stageKey] || []).concat(job);
    offPlan.push({ stage: stageKey, jobId: job.jobId });
    selected[stageKey] = job.jobId;
    renderAll();
    markDirty("day");
  }

  const onClick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.tab) { setTab(b.dataset.tab); return; }
    if (b.dataset.job) { selected[b.dataset.stage] = b.dataset.job; renderAll(); return; }
    if (b.dataset.wpRemoveDate) { removeJobFromWeekPlan(b.dataset.wpRemoveDate, b.dataset.wpRemoveStage, b.dataset.wpRemoveJob); return; }
    if (b.dataset.wpReset) { resetWeekPlan(); return; }
    if (b.dataset.addnote) { addNote(); return; }
    if (b.dataset.addbatch) { addDrawerBatch(); return; }
    if (b.dataset.oldbatches) { showOldBatches = !showOldBatches; renderDrawers(); return; }
    if (b.dataset.batch) { setDrawerBatchDone(b.dataset.batch, b.dataset.done === "1"); return; }
    if (b.dataset.sp) { sprayBump(b.dataset.sp, b.dataset.sec, parseInt(b.dataset.d, 10)); return; }
    if (b.dataset.k) { bump(b.dataset.k, parseInt(b.dataset.d, 10)); }
  };
  root.addEventListener("click", onClick);
  const onKeydown = (e) => {
    if (e.key === "Enter" && e.target && e.target.id === "note-input") addNote();
    if (e.key === "Enter" && e.target && (e.target.id === "batch-drawers" || e.target.id === "batch-spice")) addDrawerBatch();
  };
  root.addEventListener("keydown", onKeydown);
  // "change" (fires on blur/Enter), not "input" — a weekly target shouldn't
  // save on every keystroke while someone's still typing a number.
  const onChange = (e) => {
    const t = e.target;
    // Checked first: the Sprayshop picker also carries the chip-add class
    // (for its look), which the Today handler below would otherwise catch.
    if (t && t.classList && t.classList.contains("sp-add")) {
      if (t.value) addJobToSpraySection(t.dataset.spAdd, t.value);
      return;
    }
    if (t && t.classList && t.classList.contains("wp-input")) {
      setWeeklyTarget(t.dataset.wpDate, t.dataset.wpStage, t.dataset.wpJob, t.value);
    }
    if (t && t.classList && t.classList.contains("wp-add") && t.value) {
      addJobToWeekPlan(t.dataset.wpAddDate, t.dataset.wpAddStage, t.value);
    }
    if (t && t.classList && t.classList.contains("chip-add") && t.value) {
      addJobToStage(t.dataset.add, t.value);
    }
  };
  root.addEventListener("change", onChange);

  let unsubscribe = null;
  let interval = null;
  let tick = 0;

  // This is a wall-mounted, always-on display, so it needs to hold the
  // screen awake itself — a plain webpage doesn't get the "don't sleep,
  // something's actively happening" treatment a video app gets from the
  // TV's OS, even though its content keeps updating. The lock is released
  // automatically whenever the tab is hidden, so it has to be re-acquired
  // on visibilitychange too, not just once at load.
  let wakeLock = null;
  async function requestWakeLock() {
    if (!("wakeLock" in navigator)) return;
    try { wakeLock = await navigator.wakeLock.request("screen"); }
    catch (e) { /* not available right now (e.g. backgrounded) — visibilitychange will retry */ }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") { requestWakeLock(); pullNow(); }
    else flushNow();                    // don't sit on unsaved taps while hidden/closing
  };
  const onPageHide = () => { flushNow(); };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);

  // This is a kiosk nobody manually reloads — a wall TV or a tablet left
  // open for days. Every code fix shipped since the page was last opened
  // is invisible to it until something forces a reload; a device that's
  // been sitting on an old build keeps whatever bugs that build had, no
  // matter how many times the live site gets fixed. Checked every other
  // tick (once a minute): fetch the deployed index.html, compare its script
  // bundle against the one actually running, and reload if they differ —
  // but never on top of unsaved taps.
  const ownScriptSrc = (document.querySelector('script[type="module"]') || {}).src || "";
  async function checkForNewVersion() {
    if (!ownScriptSrc) return;
    try {
      const res = await fetch("/", { cache: "no-store" });
      const html = await res.text();
      const match = html.match(/<script[^>]+src="([^"]+)"/);
      if (!match) return;
      const latestSrc = new URL(match[1], window.location.origin).href;
      if (latestSrc === ownScriptSrc) return;
      await flushNow();
      if (!dirty.size) window.location.reload();
    } catch (e) { /* network hiccup — try again next time */ }
  }

  async function rollOverIfNewDay() {
    const nowDay = iso(new Date());
    if (nowDay === currentDay) return;
    await flushNow();                   // save anything still pending under the OLD day's keys
    if (dirty.size) return;             // couldn't save yet (offline?) — don't discard it, retry next tick
    await exclusive(async () => {
      currentDay = nowDay;
      today = {}; offPlan = []; notes = []; extraJobs = {}; selected = {};
      weekToDate = {}; weeklyTargets = {}; weeklyRemoved = {}; weeklyExtra = {}; weeklyFrozen = false;
      dayBaseline = {}; weekToDateBaseline = {};
      weekPlanBaseline = { targets: {}, removed: {}, extra: {}, frozen: false };
      sprayCounts = {}; sprayPicks = []; sprayBaseline = {};
      yesterday = {}; ySpray = {};
      try {
        const prev = await load(dayKeyFor(prevWorkingDay(curDate())));
        if (prev) { delete prev.offPlan; delete prev.notes; yesterday = prev; }
      } catch (e) { /* recap just stays empty */ }
      try {
        const ps = await load(sprayKeyFor(prevWorkingDay(curDate())));
        ySpray = (ps && ps.counts) || {};
      } catch (e) { /* recap just stays empty */ }
    });
    await pullNow();
    renderDate(); renderAll();
  }

  (async function init() {
    requestWakeLock();
    renderDate(); renderNotice();
    try {
      const y = await load(dayKeyFor(prevWorkingDay(curDate())));
      if (y) { delete y.offPlan; delete y.notes; yesterday = y; }
    } catch (e) { /* recap just stays empty */ }
    try {
      const ys = await load(sprayKeyFor(prevWorkingDay(curDate())));
      ySpray = (ys && ys.counts) || {};
    } catch (e) { /* recap just stays empty */ }
    await pullNow();
    renderAll();

    if (store && store.subscribe) {
      unsubscribe = store.subscribe((payload) => {
        // Only floor:* writes matter here — jobs/settings saves from the main
        // scheduler reach the plan through App(), not through this.
        if (payload && payload.key && !payload.key.startsWith("floor2:")) return;
        schedulePull(300);
      });
    }

    // Safety net: broadcasts are fire-and-forget, so one missed while the
    // connection dropped (wifi, TV sleeping) would otherwise leave this
    // device stale until the next write from somewhere. Re-read every 30s.
    interval = setInterval(async () => {
      tick++;
      await rollOverIfNewDay();
      if (!document.hidden) pullNow();
      renderDate(); renderWeek(); renderStages();
      if (tick % 2 === 0) await checkForNewVersion();
    }, 30000);
  })();

  return {
    onPlanChanged() { renderAll(); },
    teardown() {
      root.removeEventListener("click", onClick);
      root.removeEventListener("keydown", onKeydown);
      root.removeEventListener("change", onChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      if (wakeLock) wakeLock.release().catch(() => {});
      if (unsubscribe) unsubscribe();
      if (interval) clearInterval(interval);
      clearTimeout(pullTimer);
      flushNow();                       // don't drop taps made in the last 600ms
    },
  };
}

function FloorBoard({ scheduled, dayLayout }) {
  const rootRef = useRef(null);
  const apiRef = useRef(null);
  const planRef = useRef({ stages: {}, allJobs: [] });
  const weekPlanRef = useRef({});
  const todayKey = dayKey(new Date());
  const plan = useMemo(
    () => buildMorningBrief(scheduled, dayLayout, todayKey),
    [scheduled, dayLayout, todayKey]
  );
  planRef.current = plan;

  // Same morning-brief data "Today" uses (which jobs/cabinets the main
  // schedule has queued at each stage), computed for every weekday this
  // week instead of just today — feeds the "This week" tab's auto
  // suggestions.
  const weekPlan = useMemo(() => {
    const monday = mondayOfDate(new Date());
    const out = {};
    for (let i = 0; i < 5; i++) {
      const d = addDays(monday, i);
      out[dayKey(d)] = buildMorningBrief(scheduled, dayLayout, dayKey(d));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduled, dayLayout]);
  weekPlanRef.current = weekPlan;

  useEffect(() => {
    if (!rootRef.current) return;
    const holidaysSet = new Set(UK_BANK_HOLIDAYS);
    apiRef.current = mountFloorBoard(rootRef.current, planRef, weekPlanRef, holidaysSet);
    return () => {
      apiRef.current?.teardown?.();
      apiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    apiRef.current?.onPlanChanged?.();
  }, [plan, weekPlan]);

  return (
    <div className="floor-board-root" ref={rootRef}>
      <style>{FLOOR_BOARD_CSS}</style>
      <div className="wrap">
        <div className="top">
          <div>
            <div className="brand serif">EVIE WILLOW</div>
            <div className="sub serif">Workshop floor board</div>
          </div>
          <div>
            <div className="today-date serif" id="dateline">—</div>
            <div className="today-sub" id="weekline">—</div>
          </div>
        </div>
        <div className="tabbar" role="tablist">
          <button id="tab-today" className="tabbtn" data-tab="today" role="tab" aria-selected="true">Today</button>
          <button id="tab-weekplan" className="tabbtn" data-tab="weekplan" role="tab" aria-selected="false">This week</button>
          <button id="tab-drawers" className="tabbtn" data-tab="drawers" role="tab" aria-selected="false">Drawers</button>
          <button id="tab-sprayshop" className="tabbtn" data-tab="sprayshop" role="tab" aria-selected="false">Sprayshop</button>
        </div>
        <div id="panel-today">
          <div className="pipe" id="pipe" />
          <div className="weekstrip" id="weekstrip" />
          <h2 className="sec">Today · tap as each cabinet clears a stage</h2>
          <div className="stages" id="stages" />
          <div className="notice" id="notice" />
          <div className="bottom-row">
            <div className="notes-wrap">
              <h2 className="sec">Notes</h2>
              <div className="note-row">
                <input id="note-input" type="text" placeholder="Add a note about today..." maxLength={200} />
                <button data-addnote="1">Add</button>
              </div>
              <div id="notes-list" />
            </div>
            <div className="yesterday-wrap">
              <h2 className="sec">Yesterday</h2>
              <div id="yesterday" />
            </div>
          </div>
        </div>
        <div id="panel-weekplan" style={{ display: "none" }}>
          <h2 className="sec">This week's plan · Harry &amp; Jon set each day's real target</h2>
          <div className="wp-notice">Job names come from the main schedule. The jobs and numbers are yours: the first time you change anything, this whole week is locked to what's shown, so later changes to the main schedule can't bring in other jobs. Type over a number, tap × to remove a job, or "+ add job" to bring one in.</div>
          <div className="wp-status" id="wp-status" />
          <div className="wp-grid" id="weekplan" />
        </div>
        <div id="panel-drawers" style={{ display: "none" }}>
          <h2 className="sec">Drawers and spice racks per job · mark complete once boxed off</h2>
          <div className="batches-wrap">
            <div className="batch-row">
              <select id="batch-job" aria-label="Job" defaultValue=""
                style={{ flex: 1, border: "1px solid var(--rule)", borderRadius: 4, padding: "9px 10px", fontSize: 13, background: "#fff", color: "var(--ink)", fontFamily: "Inter,sans-serif" }}>
                <option value="">Pick a job…</option>
              </select>
              <input id="batch-drawers" type="number" min="0" inputMode="numeric" placeholder="Drawers" aria-label="Drawers in this job" />
              <input id="batch-spice" type="number" min="0" inputMode="numeric" placeholder="Spice racks" aria-label="Spice racks in this job" style={{ width: 104 }} />
              <button data-addbatch="1">Save</button>
            </div>
            <div className="wp-notice" style={{ margin: "-6px 0 12px" }}>Pick a job and enter how many drawers and spice racks it has. The sprayshop sees it straight away and ticks them off as they're lacquered. Saving a job that's already listed changes its numbers.</div>
            <div id="drawer-list" />
          </div>
        </div>
        <div id="panel-sprayshop" style={{ display: "none" }}>
          <div className="sp-summary" id="sp-summary" />
          <h2 className="sec">Sprayshop · pick the job, then tap as each coat is finished</h2>
          <div className="stages" id="sprayshop" />
          <div className="sp-rates" id="sp-rates" />
        </div>
      </div>
    </div>
  );
}

export default App;
