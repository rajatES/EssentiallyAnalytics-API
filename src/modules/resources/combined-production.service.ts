import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CfPiece } from '../critical-flow/entities/cf-piece.entity';
import * as cfStages from '../critical-flow/stages';
import { YpPiece } from '../yahoo-production/entities/yp-piece.entity';
import * as ypStages from '../yahoo-production/stages';
import { activeDayCount, perDay } from '../production/analytics';
import { buildNameResolver } from '../production/name-resolver';
import { clean, normalizeTitleKey, toDateOnly } from '../production/normalization';
import { opsDayOf, shiftDate } from '../production/time';
import { ResPerson } from './entities/res-person.entity';
import { FLOAT_POOLS, canonicalDivision } from './divisions';
import { BbNewsService, type BbNewsPiece } from './bb-news.service';

export interface Split {
  yahoo: number;
  nonYahoo: number;
  total: number;
}

export interface CombinedProductionResult {
  startDate: string | null;
  endDate: string | null;
  totals: { submitted: Split; published: Split };
  days: { date: string; published: Split }[];
  writers: {
    writer: string;
    division: string;
    submitted: Split;
    sentBack: number;
    /** Distinct days in the range they submitted on; null for the no-writer row. */
    daysWorked: number | null;
    /** Submitted per day worked. */
    perDay: number | null;
  }[];
  editors: {
    editor: string;
    division: string;
    published: Split;
    /** Distinct days in the range they cleared a counted piece on; null for the no-editor row. */
    daysWorked: number | null;
    /** Published per day worked. */
    perDay: number | null;
  }[];
  divisions: { division: string; submitted: Split; published: Split }[];
  notes: {
    /** CF pieces also tracked on the Yahoo sheet, all dates — each counted once, as Yahoo. */
    sharedWithYahoo: number;
    /** Pieces with no stamp to place them on any day, so outside every range. */
    undated: number;
  };
}

/** Articles written, edited and published in a range. */
export interface RoundupCounts {
  written: number;
  edited: number;
  published: number;
}

export interface SheetRoundupResult {
  startDate: string | null;
  endDate: string | null;
  total: RoundupCounts;
  yahoo: RoundupSide;
  nonYahoo: RoundupSide;
  days: { date: string; yahoo: RoundupCounts; nonYahoo: RoundupCounts }[];
  notes: {
    /** CF-sheet pieces with activity in the range that the Yahoo sheet also tracks, so counted under Yahoo. */
    sharedWithYahoo: number;
    /** Pieces with no stamp to place them on any day, so outside every range. */
    undated: number;
    /**
     * The BB News workbook, read live rather than synced: when it was last
     * read, and why the latest read failed. Never read means no BB News row.
     */
    bbNews: { readAt: string | null; error: string | null };
  };
  yahooUnpublished: YahooUnpublished;
}

/**
 * Yahoo-sheet articles with a submission time and no publish time, counted
 * once they have waited `thresholdMinutes`, split by where the sheet says they
 * are. `total` is every one of them, whatever the status.
 */
export interface UnpublishedCounts {
  /** No editorial verdict yet: blank, Verifying, or anything not below. */
  notVerified: number;
  /** Marked Verified (or Scheduled / Live) but never stamped as published. */
  verified: number;
  onHold: number;
  scrapped: number;
  total: number;
}

export interface YahooUnpublished {
  thresholdMinutes: number;
  /** The moment the wait was measured to. */
  asOf: string;
  totals: UnpublishedCounts;
  /** Every division on the Yahoo sheet, zeros included. */
  divisions: ({ division: string } & UnpublishedCounts)[];
}

type UnpublishedStatus = Exclude<keyof UnpublishedCounts, 'total'>;

/** How long after submission a Yahoo article with no publish time starts counting. */
export const UNPUBLISHED_AFTER_MINUTES = 25;

/** A side's or sheet's counts, plus what is still waiting for an editor. */
export interface RoundupSheetCounts extends RoundupCounts {
  /** Written in the range and not yet through an editorial pass, as of the last sync. */
  pendingEditor: number;
}

export interface RoundupSide {
  totals: RoundupSheetCounts;
  /** One row per source sheet; for Yahoo, one per division on its single sheet. */
  sheets: ({ sheet: string } & RoundupSheetCounts)[];
}

interface Piece {
  /** Unique across both sheets: the sheet's row ID behind `cf:` or `yp:`. */
  id: string;
  title: string;
  yahoo: boolean;
  division: string;
  /** The Yahoo sheet's own Division cell; the CF sheet's division otherwise. */
  sheet: string;
  writer: string;
  editor: string;
  submittedDay: string | null;
  publishedDay: string | null;
  /** When the credited editor's pass ended — the day they worked on it. */
  editedAt: Date | null;
  /** Desk day of the last editorial pass, or null when it was never edited. */
  editedDay: string | null;
  /** Written and still waiting on its first editorial pass. */
  awaitingEditor: boolean;
  sentBack: boolean;
  /** Submitted or published, yet nothing places it on a day. */
  undated: boolean;
  /** Yahoo sheet only: submitted at this time and with no publish time since. */
  unpublished?: { submittedAt: Date; status: UnpublishedStatus };
}

export interface PublishedArticle {
  id: string;
  title: string;
  yahoo: boolean;
  division: string;
  writer: string;
  editor: string;
  publishedDay: string;
}

/** A shared title shorter than this is too generic to prove two rows are one piece. */
const MIN_TITLE_KEY = 20;

const split = (): Split => ({ yahoo: 0, nonYahoo: 0, total: 0 });
const counts = (): RoundupCounts => ({ written: 0, edited: 0, published: 0 });
const sheetCounts = (): RoundupSheetCounts => ({ ...counts(), pendingEditor: 0 });
const unpublishedCounts = (): UnpublishedCounts => ({ notVerified: 0, verified: 0, onHold: 0, scrapped: 0, total: 0 });

function unpublishedStatus(y: YpPiece): UnpublishedStatus {
  if (ypStages.isKilled(y)) return 'scrapped';
  if (ypStages.isOnHold(y)) return 'onHold';
  return ypStages.isVerified(y) ? 'verified' : 'notVerified';
}

interface Outcome {
  submitted: boolean;
  verified: boolean;
  published: boolean;
  sentBack: boolean;
  killed: boolean;
  onHold: boolean;
}

/**
 * The day a piece's editing counts on: its last pass, so a send-back is one
 * article edited, not two. An edit that ended in a scrap or a hold is not
 * counted; a piece that went live without an editor stamp falls back to its
 * publication date.
 */
function editedDayOf(lastPass: Date | null | undefined, o: Outcome, publishedDay: string | null): string | null {
  if (!o.published && (o.killed || o.onHold)) return null;
  if (lastPass) return opsDayOf(lastPass);
  return o.verified ? publishedDay : null;
}

/**
 * Written, with no editorial pass yet. Any sign that an editor finished with
 * it — a stamp, a verdict, a send-back, publication — rules it out, and a
 * scrapped or held piece is waiting on no one.
 */
function awaitingEditor(lastPass: Date | null | undefined, o: Outcome): boolean {
  return o.submitted && !lastPass && !o.verified && !o.published && !o.sentBack && !o.killed && !o.onHold;
}
const add = (s: Split, yahoo: boolean) => {
  if (yahoo) s.yahoo++;
  else s.nonYahoo++;
  s.total++;
};
const known = (n: string | null | undefined) => (n && n !== 'Unknown' ? n : '');

export const BB_NEWS = 'BB News';

/**
 * BB News rows as roundup pieces, on Critical Flow's rules: written on the
 * desk day of submission (else of allotment), edited on the day of the last
 * pass. Published on the WordPress live date, or where the sheet has none, on
 * the day final verification signed it off: the live-time columns stopped
 * filling on 15 Oct 2026 and were never filled in May, while final
 * verification runs throughout and matches the live count where both exist.
 * Rows the Yahoo sheet also tracks are left to it, as CF twins are.
 */
function bbNewsPieces(rows: BbNewsPiece[], onYahooSheet: Set<string>, now = new Date()): Piece[] {
  const out: Piece[] = [];
  for (const b of rows) {
    const key = normalizeTitleKey(b.title);
    if (key.length >= MIN_TITLE_KEY && onYahooSheet.has(key)) continue;

    const statuses = b.passes.map((p) => p.status).filter(Boolean);
    const latest = statuses[statuses.length - 1] ?? '';
    const firstPass = b.passes[0]?.at ?? null;
    const lastPass = [...b.passes].reverse().find((p) => p.at)?.at ?? null;
    // A scheduled post carries its go-live time before it is live.
    const scheduled = b.wpStatus === 'scheduled-pending' && (!b.liveAt || b.liveAt > now);
    const published =
      !scheduled &&
      (b.wpStatus === 'publish' ||
        !!b.liveAt ||
        !!b.finalVerifiedAt ||
        statuses.some((s) => s === 'Published' || s === 'PR Published'));
    const o: Outcome = {
      submitted: !!b.submittedAt || b.hasStagingLink || statuses.length > 0 || !!lastPass || !!b.editor,
      verified: published || statuses.some((s) => ['Verified', 'Published', 'PR Published', 'Scheduled'].includes(s)),
      published,
      sentBack: statuses.includes('Sent Back') || b.passes.slice(1).some((p) => p.status || p.at),
      killed: latest === 'Scrapped',
      onHold: latest === 'On Hold',
    };
    const stamp = b.submittedAt || firstPass;
    const anchorDay = toDateOnly(b.allottedAt || b.submittedAt || firstPass || b.liveAt);
    const submittedDay = o.submitted ? (stamp ? opsDayOf(stamp) : anchorDay) : null;
    const publishedDay = published ? toDateOnly(b.liveAt ?? b.finalVerifiedAt ?? lastPass) : null;
    out.push({
      id: `bb:${b.ref}`,
      title: b.title,
      yahoo: true,
      division: BB_NEWS,
      sheet: BB_NEWS,
      writer: b.writer,
      editor: b.editor,
      submittedDay,
      publishedDay,
      editedAt: lastPass,
      editedDay: editedDayOf(lastPass, o, publishedDay),
      awaitingEditor: awaitingEditor(lastPass, o),
      sentBack: o.sentBack,
      undated: (o.submitted && !submittedDay) || (published && !publishedDay),
    });
  }
  return out;
}

// Pieces the sheet credits to nobody still count toward the totals, so the
// people tables carry them as a row of their own and always add up — 300
// September CF publications had no editor named (Golf stopped filling it in).
export const NO_WRITER = 'No writer recorded';
export const NO_EDITOR = 'No editor recorded';

/**
 * Yahoo and Critical Flow production side by side, split the way the desk's
 * own Summary tabs split it: writers by what they submitted, editors and days
 * by what was published.
 *
 * The Yahoo sheet decides what counts as Yahoo. A CF piece marked for Yahoo is
 * usually tracked again on the Yahoo sheet under the same title (354 in
 * September); that pair is one article, counted once, as Yahoo, with the Yahoo
 * row's publisher credited. Everything else on the CF sheets is Non-Yahoo.
 *
 * Days: a submission counts on its desk day (IST, 00:00–03:59 rolled into the
 * previous night's shift); a publication on the date each sheet records it —
 * the Yahoo publishing stamp, the CF "Date EST" column.
 */
@Injectable()
export class CombinedProductionService {
  constructor(
    @InjectRepository(CfPiece) private readonly cfRepo: Repository<CfPiece>,
    @InjectRepository(YpPiece) private readonly ypRepo: Repository<YpPiece>,
    @InjectRepository(ResPerson) private readonly peopleRepo: Repository<ResPerson>,
    private readonly bbNews: BbNewsService,
  ) {}

  /**
   * Every piece on both sheets, each article once. CF rows the Yahoo sheet also
   * tracks come back separately as `twins` and are left out of `pieces`.
   */
  private async loadPieces(): Promise<{ pieces: Piece[]; twins: Piece[] }> {
    const [cf, yp] = await Promise.all([this.cfRepo.find(), this.ypRepo.find()]);

    const pieces: Piece[] = [];
    const twins: Piece[] = [];
    const yahooByTitle = new Map<string, YpPiece>();
    for (const y of yp) {
      const key = normalizeTitleKey(y.title);
      if (key.length >= MIN_TITLE_KEY && !yahooByTitle.has(key)) yahooByTitle.set(key, y);
    }

    const cfTwinWriter = new Map<YpPiece, string>();
    for (const p of cf) {
      const key = normalizeTitleKey(p.title);
      const twin = key.length >= MIN_TITLE_KEY ? yahooByTitle.get(key) : undefined;
      if (twin && known(p.writer)) cfTwinWriter.set(twin, p.writer);
      const stamp = p.submittedAt || p.editorAt;
      const published = cfStages.isPublished(p);
      const submittedDay = cfStages.isSubmitted(p) ? (stamp ? opsDayOf(stamp) : p.date) : null;
      const publishedDay = published
        ? p.publishedDate ?? toDateOnly(p.liveAt ?? p.editorAt2 ?? p.editorAt ?? null)
        : null;
      const secondPass = !!known(p.editor2);
      const outcome: Outcome = {
        submitted: cfStages.isSubmitted(p),
        verified: cfStages.isVerified(p),
        published,
        sentBack: cfStages.isSentBack(p),
        killed: cfStages.isKilled(p),
        onHold: cfStages.isOnHold(p),
      };
      (twin ? twins : pieces).push({
        id: `cf:${p.id}`,
        title: p.title,
        yahoo: false,
        division: p.division,
        sheet: p.division,
        writer: known(p.writer),
        // The pass that cleared the piece: the second editor after a send-back.
        editor: known(p.editor2) || known(p.editor),
        submittedDay,
        publishedDay,
        editedAt: (secondPass ? p.editorAt2 ?? p.editorAt : p.editorAt) ?? null,
        editedDay: editedDayOf(p.editorAt2 ?? p.editorAt, outcome, publishedDay),
        awaitingEditor: awaitingEditor(p.editorAt2 ?? p.editorAt, outcome),
        sentBack: outcome.sentBack,
        undated: (cfStages.isSubmitted(p) && !submittedDay) || (published && !publishedDay),
      });
    }

    for (const y of yp) {
      const stamp = y.submittedAt || y.editorAt;
      const published = ypStages.isPublished(y);
      const submittedDay = ypStages.isSubmitted(y) ? (stamp ? opsDayOf(stamp) : y.date) : null;
      const publishedDay = published ? y.publishedDate ?? toDateOnly(y.liveAt ?? null) : null;
      const outcome: Outcome = {
        submitted: ypStages.isSubmitted(y),
        verified: ypStages.isVerified(y),
        published,
        sentBack: false,
        killed: ypStages.isKilled(y),
        onHold: ypStages.isOnHold(y),
      };
      pieces.push({
        id: `yp:${y.id}`,
        title: y.title,
        yahoo: true,
        division: canonicalDivision(y.division).division,
        sheet: clean(y.division) || 'Unknown',
        writer: known(y.writer) || cfTwinWriter.get(y) || '',
        editor: known(y.editor),
        submittedDay,
        publishedDay,
        editedAt: y.editorAt ?? null,
        editedDay: editedDayOf(y.editorAt, outcome, publishedDay),
        awaitingEditor: awaitingEditor(y.editorAt, outcome),
        sentBack: false,
        undated: (ypStages.isSubmitted(y) && !submittedDay) || (published && !publishedDay),
        // The WP live time counts as a publish time too; it is rarely filled
        // when the publishing stamp is not.
        unpublished:
          y.submittedAt && !y.editorAt && !y.liveAt
            ? { submittedAt: y.submittedAt, status: unpublishedStatus(y) }
            : undefined,
      });
    }

    return { pieces, twins };
  }

  private nameResolver(people: ResPerson[], pieces: Piece[]) {
    return buildNameResolver(
      people.flatMap((s) => [
        { division: s.primaryDivision, name: s.name, floats: FLOAT_POOLS.has(s.primaryDivision) },
        ...(s.secondaryDivisions || []).map((d) => ({ division: d, name: s.name })),
      ]),
      pieces.map((p) => ({
        division: p.division,
        writer: p.writer || 'Unknown',
        editor: p.editor || 'Unknown',
        allottedBy: 'Unknown',
      })),
    );
  }

  /**
   * Every published article once, CF↔Yahoo twins under Yahoo, with writer and
   * editor credited exactly as `get()` credits them.
   */
  async publishedArticles(): Promise<PublishedArticle[]> {
    const [{ pieces }, people] = await Promise.all([this.loadPieces(), this.peopleRepo.find()]);
    const resolve = this.nameResolver(people, pieces);
    return pieces
      .filter((p) => p.publishedDay)
      .map((p) => ({
        id: p.id,
        title: p.title,
        yahoo: p.yahoo,
        division: p.division,
        writer: p.writer ? resolve(p.writer, p.division) : NO_WRITER,
        editor: p.editor ? resolve(p.editor, p.division) : NO_EDITOR,
        publishedDay: p.publishedDay!,
      }));
  }

  async get(params: {
    startDate?: string;
    endDate?: string;
    divisions?: string[];
  }): Promise<CombinedProductionResult> {
    const [{ pieces, twins }, people] = await Promise.all([this.loadPieces(), this.peopleRepo.find()]);
    const sharedWithYahoo = twins.length;
    const resolve = this.nameResolver(people, pieces);

    const wantDivisions = params.divisions?.length
      ? new Set(params.divisions.map((d) => canonicalDivision(d).division))
      : null;
    const inRange = (day: string | null) =>
      !!day &&
      (!params.startDate || day >= params.startDate) &&
      (!params.endDate || day <= params.endDate);

    const totals = { submitted: split(), published: split() };
    const byDay = new Map<string, Split>();
    type Tally = { divisions: Map<string, number>; pieces: Piece[] };
    const byWriter = new Map<string, Tally & { submitted: Split; sentBack: number }>();
    const byEditor = new Map<string, Tally & { published: Split }>();
    const byDivision = new Map<string, { submitted: Split; published: Split }>();
    const divisionRow = (d: string) => {
      if (!byDivision.has(d)) byDivision.set(d, { submitted: split(), published: split() });
      return byDivision.get(d)!;
    };
    let undated = 0;

    for (const p of pieces) {
      if (wantDivisions && !wantDivisions.has(p.division)) continue;
      if (p.undated) undated++;

      if (p.submittedDay && inRange(p.submittedDay)) {
        add(totals.submitted, p.yahoo);
        add(divisionRow(p.division).submitted, p.yahoo);
        {
          const name = p.writer ? resolve(p.writer, p.division) : NO_WRITER;
          if (!byWriter.has(name)) {
            byWriter.set(name, { divisions: new Map(), pieces: [], submitted: split(), sentBack: 0 });
          }
          const w = byWriter.get(name)!;
          w.pieces.push(p);
          add(w.submitted, p.yahoo);
          if (p.sentBack) w.sentBack++;
          w.divisions.set(p.division, (w.divisions.get(p.division) ?? 0) + 1);
        }
      }

      if (p.publishedDay && inRange(p.publishedDay)) {
        add(totals.published, p.yahoo);
        add(divisionRow(p.division).published, p.yahoo);
        if (!byDay.has(p.publishedDay)) byDay.set(p.publishedDay, split());
        add(byDay.get(p.publishedDay)!, p.yahoo);
        {
          const name = p.editor ? resolve(p.editor, p.division) : NO_EDITOR;
          if (!byEditor.has(name)) byEditor.set(name, { divisions: new Map(), pieces: [], published: split() });
          const e = byEditor.get(name)!;
          e.pieces.push(p);
          add(e.published, p.yahoo);
          e.divisions.set(p.division, (e.divisions.get(p.division) ?? 0) + 1);
        }
      }
    }

    // Every day of a bounded range gets a row, so a day nothing was published
    // reads as 0 rather than vanishing from the table.
    const days: CombinedProductionResult['days'] = [];
    if (params.startDate && params.endDate && params.startDate <= params.endDate) {
      for (let d = params.startDate; d <= params.endDate; d = shiftDate(d, 1)) {
        days.push({ date: d, published: byDay.get(d) ?? split() });
      }
    } else {
      for (const [date, published] of byDay) days.push({ date, published });
    }
    days.sort((a, b) => b.date.localeCompare(a.date));

    const mainDivision = (m: Map<string, number>) =>
      [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';

    // Days worked, inside the range only, so an average is over the days a
    // person actually worked rather than the length of the filter. Writers work
    // on the day they submit; editors on the day their pass ended, falling back
    // to the sheet's publication date when that stamp is missing or outside.
    const range = { startDate: params.startDate, endDate: params.endDate };
    const worked = (days: number, total: number) => ({ daysWorked: days, perDay: perDay(total, days) });
    const nobody = { daysWorked: null, perDay: null };

    return {
      startDate: params.startDate ?? null,
      endDate: params.endDate ?? null,
      totals,
      days,
      writers: [...byWriter.entries()]
        .map(([writer, w]) => ({
          writer,
          division: writer === NO_WRITER ? '' : mainDivision(w.divisions),
          submitted: w.submitted,
          sentBack: w.sentBack,
          ...(writer === NO_WRITER
            ? nobody
            : worked(activeDayCount(w.pieces, (p) => p.submittedDay, range), w.submitted.total)),
        }))
        .sort((a, b) => b.submitted.total - a.submitted.total || a.writer.localeCompare(b.writer)),
      editors: [...byEditor.entries()]
        .map(([editor, e]) => ({
          editor,
          division: editor === NO_EDITOR ? '' : mainDivision(e.divisions),
          published: e.published,
          ...(editor === NO_EDITOR
            ? nobody
            : worked(
                activeDayCount(e.pieces, (p) => p.editedAt, { ...range, fallback: (p) => p.publishedDay }),
                e.published.total,
              )),
        }))
        .sort((a, b) => b.published.total - a.published.total || a.editor.localeCompare(b.editor)),
      divisions: [...byDivision.entries()]
        .map(([division, d]) => ({ division, ...d }))
        .sort((a, b) => b.published.total - a.published.total || a.division.localeCompare(b.division)),
      notes: { sharedWithYahoo, undated },
    };
  }

  /**
   * Written, edited and published per source sheet, Yahoo and Non-Yahoo apart,
   * on the same rules as `get()`: written is submitted, by desk day; published
   * by each sheet's publication date; edited on the desk day of the last pass.
   * Pending editor is what was written in the range and is still unedited now.
   * Every sheet that has ever synced gets a row, so a quiet one reads 0.
   *
   * Yahoo also takes in the BB News workbook, which only the roundup counts;
   * `get()` and the Combined tab are the two sheets alone.
   *
   * `yahooUnpublished` is the Yahoo sheet alone: BB News stopped filling its
   * live-time columns in October, so nearly every row of it would read as
   * never published.
   */
  async roundup(params: { startDate?: string; endDate?: string }, now = new Date()): Promise<SheetRoundupResult> {
    const [{ pieces: synced, twins }, bb] = await Promise.all([this.loadPieces(), this.bbNews.read()]);
    const onYahooSheet = new Set(
      synced.filter((p) => p.yahoo).map((p) => normalizeTitleKey(p.title)).filter((k) => k.length >= MIN_TITLE_KEY),
    );
    const pieces = bb.readAt ? [...synced, ...bbNewsPieces(bb.pieces, onYahooSheet)] : synced;
    const inRange = (day: string | null) =>
      !!day &&
      (!params.startDate || day >= params.startDate) &&
      (!params.endDate || day <= params.endDate);

    const total = counts();
    const sides = { yahoo: new Map<string, RoundupSheetCounts>(), nonYahoo: new Map<string, RoundupSheetCounts>() };
    const sideTotals = { yahoo: sheetCounts(), nonYahoo: sheetCounts() };
    const byDay = new Map<string, { yahoo: RoundupCounts; nonYahoo: RoundupCounts }>();
    const dayRow = (d: string) => {
      if (!byDay.has(d)) byDay.set(d, { yahoo: counts(), nonYahoo: counts() });
      return byDay.get(d)!;
    };
    for (const p of twins) {
      if (!sides.nonYahoo.has(p.sheet)) sides.nonYahoo.set(p.sheet, sheetCounts());
    }
    if (bb.readAt) sides.yahoo.set(BB_NEWS, sheetCounts());

    const unpublishedBefore = now.getTime() - UNPUBLISHED_AFTER_MINUTES * 60_000;
    const unpublishedTotals = unpublishedCounts();
    const unpublishedByDivision = new Map<string, UnpublishedCounts>();

    let undated = 0;
    for (const p of pieces) {
      if (p.id.startsWith('yp:')) {
        if (!unpublishedByDivision.has(p.sheet)) unpublishedByDivision.set(p.sheet, unpublishedCounts());
        const u = p.unpublished;
        if (u && inRange(p.submittedDay) && u.submittedAt.getTime() <= unpublishedBefore) {
          const row = unpublishedByDivision.get(p.sheet)!;
          row[u.status]++;
          row.total++;
          unpublishedTotals[u.status]++;
          unpublishedTotals.total++;
        }
      }

      const side = p.yahoo ? 'yahoo' : 'nonYahoo';
      if (!sides[side].has(p.sheet)) sides[side].set(p.sheet, sheetCounts());
      const sheet = sides[side].get(p.sheet)!;
      if (p.undated) undated++;

      const tally = (measure: keyof RoundupCounts, day: string | null) => {
        if (!day || !inRange(day)) return;
        total[measure]++;
        sideTotals[side][measure]++;
        sheet[measure]++;
        dayRow(day)[side][measure]++;
      };
      tally('written', p.submittedDay);
      tally('edited', p.editedDay);
      tally('published', p.publishedDay);
      if (p.awaitingEditor && inRange(p.submittedDay)) {
        sideTotals[side].pendingEditor++;
        sheet.pendingEditor++;
      }
    }

    const days: SheetRoundupResult['days'] = [];
    if (params.startDate && params.endDate && params.startDate <= params.endDate) {
      for (let d = params.startDate; d <= params.endDate; d = shiftDate(d, 1)) {
        days.push({ date: d, ...(byDay.get(d) ?? { yahoo: counts(), nonYahoo: counts() }) });
      }
    } else {
      for (const [date, row] of byDay) days.push({ date, ...row });
    }
    days.sort((a, b) => b.date.localeCompare(a.date));

    const sheetRows = (m: Map<string, RoundupSheetCounts>) =>
      [...m.entries()]
        .map(([sheet, c]) => ({ sheet, ...c }))
        .sort((a, b) => b.published - a.published || b.written - a.written || a.sheet.localeCompare(b.sheet));

    return {
      startDate: params.startDate ?? null,
      endDate: params.endDate ?? null,
      total,
      yahoo: { totals: sideTotals.yahoo, sheets: sheetRows(sides.yahoo) },
      nonYahoo: { totals: sideTotals.nonYahoo, sheets: sheetRows(sides.nonYahoo) },
      days,
      notes: {
        sharedWithYahoo: twins.filter((p) => inRange(p.submittedDay) || inRange(p.editedDay) || inRange(p.publishedDay))
          .length,
        undated,
        bbNews: { readAt: bb.readAt?.toISOString() ?? null, error: bb.error },
      },
      yahooUnpublished: {
        thresholdMinutes: UNPUBLISHED_AFTER_MINUTES,
        asOf: now.toISOString(),
        totals: unpublishedTotals,
        divisions: [...unpublishedByDivision.entries()]
          .map(([division, c]) => ({ division, ...c }))
          .sort((a, b) => b.total - a.total || a.division.localeCompare(b.division)),
      },
    };
  }
}
