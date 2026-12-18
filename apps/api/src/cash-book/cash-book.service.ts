import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  forwardRef,
} from "@nestjs/common";
import { and, asc, eq, gte, isNull, lte, ne, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { pg } from "@ap-pos/db";
import { DatabaseService } from "../db/database.service";
import { ShiftsService } from "../shifts/shifts.service";
import { calcDailyCommission } from "@ap-pos/shared";
import type {
  CashBookDaySummary,
  CashBookDirection,
  CashBookEntryRecord,
  CashBookKind,
  CashBookMonthReport,
  CashReconcileDayReport,
  CashReconcileMonthReport,
  UpsertCashBookEntryDto,
  UpsertCashReconcileDto,
} from "./cash-book.types";

/** ค่าแรง ปอ: 500 ก่อนกลางเดือน 8 แล้วเป็น 800 */
const OWNER_DAILY_BAHT_OLD = 500;
const OWNER_DAILY_BAHT_NEW = 800;
/** เริ่มคิด 800 ตั้งแต่วันนี้ (ประมาณกลางเดือน 8) */
const OWNER_RATE_FROM = "2026-08-16";
/** ค่าเช่าต่อสาขา ต่อวัน — เฉพาะสาขาที่เปิดแล้ว */
const RENT_PER_BRANCH_BAHT = 500;
/** สาขาที่ยังไม่เปิด ไม่คิดค่าเช่าอัตโนมัติ (บ้านฆ้องเปิดแล้ว — ไม่ยกเว้น) */
const RENT_EXCLUDED_BRANCH_IDS = new Set<string>();

/** ค่าแรงแอ๊ด รายวัน (แก้/ลบได้) */
const AD_WAGE_BAHT = 300;
/** ค่าไปโรงเรียนลูก จ–ศ (แก้/ลบได้) */
const SCHOOL_FEE_BAHT = 160;

/**
 * ค่าแรง+คอมก่อนขึ้นระบบ (ยังไม่มีรอบของพนักงานจริง)
 * เจ็ดเสมียน → พลอย · หลุมดิน → นุ่น
 * คิดจากยอดขายสาขา ถ้าวันนั้นยังไม่มีรายการจากรอบของคนนี้
 */
const PRE_SYSTEM_BRANCH_STAFF: Array<{
  branchId: string;
  staffId: string;
  fromDay: string;
  untilDay: string;
}> = [
  {
    branchId: "branch-002",
    staffId: "staff-002-ap",
    fromDay: "2026-03-31",
    untilDay: "2026-08-29",
  },
  {
    branchId: "branch-001",
    staffId: "staff-002-ap2",
    fromDay: "2026-03-31",
    untilDay: "2026-09-04",
  },
];

function ownerDailyBaht(day: string) {
  return day >= OWNER_RATE_FROM ? OWNER_DAILY_BAHT_NEW : OWNER_DAILY_BAHT_OLD;
}

/** จ–ศ ตามปฏิทินไทย (0=อา … 6=ส) */
function bangkokWeekday(day: string) {
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Bangkok",
    weekday: "short",
  }).format(new Date(`${day}T12:00:00+07:00`));
  const map: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return map[label] ?? 0;
}

function isBangkokWeekday(day: string) {
  const w = bangkokWeekday(day);
  return w >= 1 && w <= 5;
}

function isBangkokSunday(day: string) {
  return bangkokWeekday(day) === 0;
}

/** ข้อความที่พนักงานกรอกตอนจ่ายจากลิ้นชัก — ไม่เก็บข้อความระบบ */
function drawerDetailNote(
  note: string | null | undefined,
  description?: string | null,
) {
  const n = String(note ?? "").trim();
  if (!n || n === "อัตโนมัติจากค่าใช้จ่ายลิ้นชัก") return null;
  const d = String(description ?? "").trim();
  if (d && n === d) return null;
  return n;
}

/** รายการยอดยกมาในสมุด (สุทธิค้างยกมาต้นเดือน) — ไม่นับเป็นยืมใหม่ */
function isLoanCarryDescription(description: string | null | undefined) {
  const d = String(description ?? "").trim();
  return /ยกมา/.test(d);
}

/** ชื่อคนจากข้อความยืม/คืน เช่น ยืมแอ๊ด · คืนเจ้าของ (ปอ) — ไม่ใช้กับยอดยกมา */
function loanPersonFromDescription(description: string | null | undefined) {
  const raw = String(description ?? "").trim();
  if (!raw || isLoanCarryDescription(raw)) return "ไม่ระบุ";

  const paren = raw.match(/\(([^)]+)\)\s*$/u);
  if (paren?.[1]?.trim()) return normalizeLoanPerson(paren[1]);

  let rest = raw
    .replace(/^(ยืม|คืน)\s*/u, "")
    .replace(/^(จาก|ให้|แก่)\s*/u, "")
    .replace(/^เจ้าของ\s*/u, "")
    .replace(/\s*สำรอง\s*จ่าย\s*/gu, " ")
    .replace(/\([^)]*\)/gu, " ")
    .trim();

  rest = rest.replace(/[\s·\-–—_/]+/gu, " ").trim();
  if (!rest) return "ไม่ระบุ";
  return normalizeLoanPerson(rest);
}

function normalizeLoanPerson(name: string) {
  const n = String(name ?? "")
    .trim()
    .replace(/^[\s·\-–—_/]+|[\s·\-–—_/]+$/gu, "");
  if (!n) return "ไม่ระบุ";
  if (/แ(?:อ|๊)ด|แอด/u.test(n) || /^ad$/i.test(n)) return "แอ๊ด";
  if (/ปอ/u.test(n)) return "ปอ";
  return n;
}

type LoanPersonBucket = {
  person: string;
  /** รวม = ค้างยกมาที่คำนวณจากยืม−คืนก่อนหน้า (ไม่ใช่รายการยอดยกมาในสมุด) */
  loanOpening: number;
  loanIn: number;
  loanOut: number;
  loanDue: number;
};

function emptyLoanPersonBucket(person: string): LoanPersonBucket {
  return {
    person,
    loanOpening: 0,
    loanIn: 0,
    loanOut: 0,
    loanDue: 0,
  };
}

function num(v: unknown, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function now() {
  return new Date();
}

function bangkokToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function isIsoDay(v: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function isIsoMonth(v: string) {
  return /^\d{4}-\d{2}$/.test(v);
}

function daysInMonth(month: string) {
  const [y, m] = month.split("-").map(Number);
  return new Date(y!, m!, 0).getDate();
}

function lastAutoDayInMonth(month: string) {
  const today = bangkokToday();
  const last = daysInMonth(month);
  if (month > today.slice(0, 7)) return 0;
  if (month < today.slice(0, 7)) return last;
  return Number(today.slice(8, 10));
}

type AutoLine = {
  sourceKey: string;
  entryDate: string;
  direction: CashBookDirection;
  kind: CashBookKind;
  branchId?: string | null;
  amount: number;
  description: string;
  note?: string | null;
  /**
   * sync = เขียนทับทุกครั้ง (ยอดขาย/ค่าแรงระบบ)
   * flex = สร้างครั้งเดียว แก้/ลบได้ ไม่เขียนทับ
   */
  mode?: "sync" | "flex";
};

@Injectable()
export class CashBookService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(forwardRef(() => ShiftsService))
    private readonly shifts: ShiftsService,
  ) {}

  private toRecord(
    row: typeof pg.cashBookEntries.$inferSelect,
    names?: { branchName?: string | null; categoryName?: string | null },
  ): CashBookEntryRecord {
    const sourceKey = row.sourceKey ?? null;
    return {
      id: row.id,
      entryDate: row.entryDate,
      direction: row.direction as CashBookDirection,
      kind: row.kind as CashBookKind,
      branchId: row.branchId ?? null,
      branchName: names?.branchName ?? null,
      categoryId: row.categoryId ?? null,
      categoryName: names?.categoryName ?? null,
      amount: num(row.amount),
      description: row.description ?? null,
      note: row.note ?? null,
      sourceKey,
      auto: Boolean(sourceKey),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private validateDto(dto: UpsertCashBookEntryDto) {
    if (!isIsoDay(dto.entryDate)) {
      throw new BadRequestException("วันที่ไม่ถูกต้อง");
    }
    if (dto.direction !== "in" && dto.direction !== "out") {
      throw new BadRequestException("ทิศทางต้องเป็น in หรือ out");
    }
    const kind = dto.kind;
    if (!["sale", "loan", "expense", "other"].includes(kind)) {
      throw new BadRequestException("ชนิดรายการไม่ถูกต้อง");
    }
    const amount = Math.round(num(dto.amount) * 100) / 100;
    if (!(amount > 0)) throw new BadRequestException("จำนวนเงินต้องมากกว่า 0");

    if (kind === "sale") {
      if (dto.direction !== "in") {
        throw new BadRequestException("รายได้ต้องเป็นเงินเข้า");
      }
      if (!dto.branchId?.trim()) {
        throw new BadRequestException("เลือกรายได้ต้องระบุสาขา");
      }
    }
    if (kind === "expense" && dto.direction !== "out") {
      throw new BadRequestException("ค่าใช้จ่ายต้องเป็นเงินออก");
    }
    // loan: เข้า = ยืมจากเจ้าของ · ออก = คืนเจ้าของ
    if (kind === "loan" || kind === "other") {
      if (!String(dto.description ?? "").trim()) {
        throw new BadRequestException("กรอกรายละเอียด");
      }
    }
    if (kind === "expense" && !dto.categoryId?.trim()) {
      if (!String(dto.description ?? "").trim()) {
        throw new BadRequestException("เลือกประเภท หรือกรอกรายละเอียด");
      }
    }
    return amount;
  }

  private async activeBranches() {
    const rows = await this.database.db
      .select({ id: pg.branches.id, name: pg.branches.name })
      .from(pg.branches)
      .where(and(eq(pg.branches.active, 1), isNull(pg.branches.deletedAt)))
      .orderBy(asc(pg.branches.name));
    return rows;
  }

  /** สาขาที่เปิดแล้ว — ใช้คิดค่าเช่ารายวัน */
  private async rentBranches() {
    const rows = await this.activeBranches();
    return rows.filter((b) => !RENT_EXCLUDED_BRANCH_IDS.has(b.id));
  }

  private async salesByBranchForDay(day: string) {
    const start = new Date(`${day}T00:00:00+07:00`);
    const end = new Date(`${day}T23:59:59.999+07:00`);
    const rows = await this.database.db
      .select({
        branchId: pg.sales.branchId,
        branchName: pg.branches.name,
        method: pg.salePayments.method,
        amount: sql<string>`sum(${pg.salePayments.amount})`,
        billCount: sql<number>`count(distinct ${pg.sales.id})::int`,
      })
      .from(pg.salePayments)
      .innerJoin(pg.sales, eq(pg.salePayments.saleId, pg.sales.id))
      .leftJoin(pg.branches, eq(pg.sales.branchId, pg.branches.id))
      .where(
        and(
          eq(pg.sales.status, "completed"),
          gte(pg.sales.createdAt, start),
          lte(pg.sales.createdAt, end),
        ),
      )
      .groupBy(pg.sales.branchId, pg.branches.name, pg.salePayments.method);

    type Agg = {
      branchId: string;
      branchName: string;
      cash: number;
      transfer: number;
      government: number;
      transferBills: number;
      billCount: number;
    };
    const map = new Map<string, Agg>();
    for (const r of rows) {
      const cur = map.get(r.branchId) ?? {
        branchId: r.branchId,
        branchName: r.branchName ?? r.branchId,
        cash: 0,
        transfer: 0,
        government: 0,
        transferBills: 0,
        billCount: 0,
      };
      const amount = Math.round(num(r.amount) * 100) / 100;
      const bills = Number(r.billCount) || 0;
      if (r.method === "cash") cur.cash += amount;
      else if (r.method === "transfer") {
        cur.transfer += amount;
        cur.transferBills += bills;
      } else if (r.method === "government") cur.government += amount;
      cur.billCount = Math.max(cur.billCount, bills);
      map.set(r.branchId, cur);
    }

    return [...map.values()]
      .map((r) => ({
        ...r,
        cash: Math.round(r.cash * 100) / 100,
        transfer: Math.round(r.transfer * 100) / 100,
        government: Math.round(r.government * 100) / 100,
        transferBills: r.transferBills,
        amount: Math.round((r.cash + r.transfer + r.government) * 100) / 100,
      }))
      .filter((r) => r.amount > 0);
  }

  /** จำนวนบิลเงินโอน ต่อวัน×สาขา ในเดือน */
  private async transferBillsByDayBranch(month: string) {
    const from = `${month}-01`;
    const to = `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
    const start = new Date(`${from}T00:00:00+07:00`);
    const end = new Date(`${to}T23:59:59.999+07:00`);
    const dayFmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const rows = await this.database.db
      .select({
        createdAt: pg.sales.createdAt,
        branchId: pg.sales.branchId,
        saleId: pg.sales.id,
      })
      .from(pg.salePayments)
      .innerJoin(pg.sales, eq(pg.salePayments.saleId, pg.sales.id))
      .where(
        and(
          eq(pg.sales.status, "completed"),
          eq(pg.salePayments.method, "transfer"),
          gte(pg.sales.createdAt, start),
          lte(pg.sales.createdAt, end),
        ),
      );

    const map = new Map<string, Set<string>>();
    for (const r of rows) {
      const day = dayFmt.format(r.createdAt);
      const key = `${day}:${r.branchId}`;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(r.saleId);
    }
    const out = new Map<string, number>();
    for (const [k, ids] of map) out.set(k, ids.size);
    return out;
  }

  private async staffPayForDay(day: string) {
    const [y, m] = day.split("-").map(Number);
    const report = await this.shifts.commissionReport({
      year: y!,
      month: m!,
    });
    const out: Array<{
      staffId: string;
      staffName: string;
      wage: number;
      commission: number;
      amount: number;
      note?: string | null;
    }> = [];
    for (const person of report.people) {
      const d = person.days.find((x) => x.date === day);
      if (!d) continue;
      const amount = Math.round((d.wage + d.commission) * 100) / 100;
      if (amount <= 0) continue;
      out.push({
        staffId: person.staffId,
        staffName: person.staffName,
        wage: d.wage,
        commission: d.commission,
        amount,
      });
    }
    const pre = await this.preSystemStaffPayForDay(day, new Set(out.map((p) => p.staffId)));
    return [...out, ...pre];
  }

  /** ยอดขายสาขา (บาท) ของวัน — สำหรับค่าแรงก่อนขึ้นระบบ */
  private async branchSalesTotalForDay(day: string, branchId: string) {
    const start = new Date(`${day}T00:00:00+07:00`);
    const end = new Date(`${day}T23:59:59.999+07:00`);
    const rows = await this.database.db
      .select({
        total: sql<string>`coalesce(sum(${pg.sales.total}), 0)`,
      })
      .from(pg.sales)
      .where(
        and(
          eq(pg.sales.status, "completed"),
          eq(pg.sales.branchId, branchId),
          gte(pg.sales.createdAt, start),
          lte(pg.sales.createdAt, end),
        ),
      );
    return Math.round(num(rows[0]?.total) * 100) / 100;
  }

  private async loadStaffPayConfig(staffId: string) {
    const rows = await this.database.db
      .select({
        id: pg.staff.id,
        name: pg.staff.name,
        dailyWage: pg.staff.dailyWage,
        commissionEnabled: pg.staff.commissionEnabled,
        commissionStartSales: pg.staff.commissionStartSales,
        commissionStepSales: pg.staff.commissionStepSales,
        commissionPerStep: pg.staff.commissionPerStep,
      })
      .from(pg.staff)
      .where(and(eq(pg.staff.id, staffId), isNull(pg.staff.deletedAt)))
      .limit(1);
    const s = rows[0];
    if (!s) return null;
    return {
      id: s.id,
      name: s.name,
      dailyWage: Math.round(num(s.dailyWage) * 100) / 100,
      enabled: Boolean(s.commissionEnabled),
      startSales: num(s.commissionStartSales, 8000),
      stepSales: num(s.commissionStepSales, 1000),
      amountPerStep: num(s.commissionPerStep, 100),
    };
  }

  private async preSystemStaffPayForDay(
    day: string,
    alreadyPaid: Set<string>,
  ) {
    const out: Array<{
      staffId: string;
      staffName: string;
      wage: number;
      commission: number;
      amount: number;
      note?: string | null;
    }> = [];

    for (const rule of PRE_SYSTEM_BRANCH_STAFF) {
      if (day < rule.fromDay || day > rule.untilDay) continue;
      if (alreadyPaid.has(rule.staffId)) continue;

      const daySales = await this.branchSalesTotalForDay(day, rule.branchId);
      if (daySales <= 0) continue;

      const cfg = await this.loadStaffPayConfig(rule.staffId);
      if (!cfg) continue;

      const wage = isBangkokSunday(day)
        ? 800
        : cfg.dailyWage;
      const commission = calcDailyCommission(daySales, {
        enabled: cfg.enabled,
        startSales: cfg.startSales,
        stepSales: cfg.stepSales,
        amountPerStep: cfg.amountPerStep,
      }).amount;
      const amount = Math.round((wage + commission) * 100) / 100;
      if (amount <= 0) continue;

      out.push({
        staffId: cfg.id,
        staffName: cfg.name,
        wage,
        commission,
        amount,
        note: `ก่อนขึ้นระบบ · ยอดขายสาขา ${daySales.toFixed(2)}`,
      });
      alreadyPaid.add(rule.staffId);
    }
    return out;
  }

  private async drawerExpensesForDay(day: string) {
    const start = new Date(`${day}T00:00:00+07:00`);
    const end = new Date(`${day}T23:59:59.999+07:00`);
    const rows = await this.database.db
      .select({
        id: pg.expenses.id,
        branchId: pg.expenses.branchId,
        amount: pg.expenses.amount,
        description: pg.expenses.description,
        note: pg.expenses.note,
        categoryName: pg.expenseCategories.name,
      })
      .from(pg.expenses)
      .leftJoin(
        pg.expenseCategories,
        eq(pg.expenses.categoryId, pg.expenseCategories.id),
      )
      .where(
        and(
          isNull(pg.expenses.deletedAt),
          eq(pg.expenses.paidFrom, "drawer"),
          gte(pg.expenses.spentAt, start),
          lte(pg.expenses.spentAt, end),
        ),
      );

    return rows
      .map((r) => ({
        id: r.id,
        branchId: r.branchId,
        amount: Math.round(num(r.amount) * 100) / 100,
        description:
          (r.description || "").trim() ||
          r.categoryName ||
          "จ่ายจากลิ้นชัก",
        note: drawerDetailNote(r.note, r.description),
      }))
      .filter((r) => r.amount > 0);
  }

  private buildAutoLines(opts: {
    day: string;
    branches: Array<{ id: string; name: string }>;
    sales: Array<{
      branchId: string;
      branchName: string;
      cash: number;
      transfer: number;
      government: number;
      amount: number;
      billCount: number;
    }>;
    staffPay: Array<{
      staffId: string;
      staffName: string;
      wage: number;
      commission: number;
      amount: number;
      note?: string | null;
    }>;
    drawerExpenses?: Array<{
      id: string;
      branchId: string | null;
      amount: number;
      description: string;
      note?: string | null;
    }>;
  }): AutoLine[] {
    const { day, branches, sales, staffPay, drawerExpenses = [] } = opts;
    const lines: AutoLine[] = [];

    for (const s of sales) {
      if (s.cash > 0) {
        lines.push({
          sourceKey: `auto:sale:cash:${day}:${s.branchId}`,
          entryDate: day,
          direction: "in",
          kind: "sale",
          branchId: s.branchId,
          amount: s.cash,
          description: "เงินสด",
          note: `ยอดขาย ${s.branchName}`,
        });
      }
      if (s.transfer > 0) {
        lines.push({
          sourceKey: `auto:sale:xfer:${day}:${s.branchId}`,
          entryDate: day,
          direction: "in",
          kind: "sale",
          branchId: s.branchId,
          amount: s.transfer,
          description: "เงินโอน",
          note: `ยอดขาย ${s.branchName}`,
        });
      }
      if (s.government > 0) {
        lines.push({
          sourceKey: `auto:sale:gov:${day}:${s.branchId}`,
          entryDate: day,
          direction: "in",
          kind: "sale",
          branchId: s.branchId,
          amount: s.government,
          description: "สวัสดิการ",
          note: `ยอดขาย ${s.branchName}`,
        });
      }
    }

    // ชีทบัญชีไม่มีค่าแรง/เจ้าของ/ค่าเช่า — ใส่จากระบบเสมอ
    for (const p of staffPay) {
      const parts: string[] = [];
      if (p.wage > 0) parts.push(`ค่าแรง ${p.wage.toFixed(2)}`);
      if (p.commission > 0) parts.push(`คอม ${p.commission.toFixed(2)}`);
      lines.push({
        sourceKey: `auto:staff:${day}:${p.staffId}`,
        entryDate: day,
        direction: "out",
        kind: "expense",
        amount: p.amount,
        description: `ค่าแรง+คอม · ${p.staffName}`,
        note:
          p.note?.trim() ||
          parts.join(" · ") ||
          "อัตโนมัติจากรอบขาย",
      });
    }

    lines.push({
      sourceKey: `auto:owner:${day}`,
      entryDate: day,
      direction: "out",
      kind: "expense",
      amount: ownerDailyBaht(day),
      description: "ค่าแรง · ปอ",
      note:
        day >= OWNER_RATE_FROM
          ? "อัตโนมัติรายวัน 800 (ตั้งแต่กลางเดือน 8)"
          : "อัตโนมัติรายวัน 500 (ก่อนกลางเดือน 8)",
    });

    // รายจ่ายประจำที่แก้/ลบได้ — ไม่เขียนทับถ้าเคยแก้แล้ว
    lines.push({
      sourceKey: `auto:flex:ad-wage:${day}`,
      entryDate: day,
      direction: "out",
      kind: "expense",
      amount: AD_WAGE_BAHT,
      description: "ค่าแรง · แอ๊ด",
      note: "ประจำรายวัน 300 · แก้/ลบได้",
      mode: "flex",
    });
    if (isBangkokWeekday(day)) {
      lines.push({
        sourceKey: `auto:flex:school:${day}`,
        entryDate: day,
        direction: "out",
        kind: "expense",
        amount: SCHOOL_FEE_BAHT,
        description: "ค่าไปโรงเรียนลูก",
        note: "จ–ศ วันละ 160 · แก้/ลบได้",
        mode: "flex",
      });
    }

    for (const b of branches) {
      if (RENT_EXCLUDED_BRANCH_IDS.has(b.id)) continue;
      lines.push({
        sourceKey: `auto:rent:${day}:${b.id}`,
        entryDate: day,
        direction: "out",
        kind: "expense",
        branchId: b.id,
        amount: RENT_PER_BRANCH_BAHT,
        description: `ค่าเช่า · ${b.name}`,
        note: "อัตโนมัติรายวัน สาขาละ 500",
      });
    }

    // จ่ายจากลิ้นชัก POS → สมุดรายวัน (ต้นทางอยู่ที่เมนูค่าใช้จ่าย)
    for (const e of drawerExpenses) {
      lines.push({
        sourceKey: `auto:drawer-exp:${e.id}`,
        entryDate: day,
        direction: "out",
        kind: "expense",
        branchId: e.branchId,
        amount: e.amount,
        description: e.description,
        note: e.note?.trim() || null,
      });
    }

    return lines;
  }

  private async upsertAutoLine(line: AutoLine) {
    const existing = await this.database.db
      .select()
      .from(pg.cashBookEntries)
      .where(eq(pg.cashBookEntries.sourceKey, line.sourceKey))
      .limit(1);

    if (existing[0]) {
      // flex: คงค่าที่ผู้ใช้แก้/ลบไว้ ไม่เขียนทับ ไม่กู้คืน
      if (line.mode === "flex") return;

      await this.database.db
        .update(pg.cashBookEntries)
        .set({
          entryDate: line.entryDate,
          direction: line.direction,
          kind: line.kind,
          branchId: line.branchId?.trim() || null,
          amount: String(line.amount),
          description: line.description,
          note: line.note ?? null,
          updatedAt: now(),
          deletedAt: null,
        })
        .where(eq(pg.cashBookEntries.id, existing[0].id));
      return;
    }

    await this.database.db.insert(pg.cashBookEntries).values({
      id: `cbe-${randomUUID().slice(0, 10)}`,
      entryDate: line.entryDate,
      direction: line.direction,
      kind: line.kind,
      branchId: line.branchId?.trim() || null,
      categoryId: null,
      amount: String(line.amount),
      description: line.description,
      note: line.note ?? null,
      sourceKey: line.sourceKey,
      updatedAt: now(),
      deletedAt: null,
    });
  }

  private drawerExpenseSourceKey(expenseId: string) {
    return `auto:drawer-exp:${expenseId}`;
  }

  private async softDeleteBySourceKey(sourceKey: string) {
    await this.database.db
      .update(pg.cashBookEntries)
      .set({ deletedAt: now(), updatedAt: now() })
      .where(
        and(
          eq(pg.cashBookEntries.sourceKey, sourceKey),
          isNull(pg.cashBookEntries.deletedAt),
        ),
      );
  }

  /**
   * ซิงก์ค่าใช้จ่ายลิ้นชักเข้าสมุดทันทีตอนสร้าง/แก้/ลบ
   * (ensureAuto ยัง backfill ได้ถ้าเปิดสมุดทีหลัง)
   */
  async syncDrawerExpense(opts: {
    id: string;
    paidFrom: string;
    amount: number;
    description?: string | null;
    note?: string | null;
    categoryName?: string | null;
    branchId?: string | null;
    spentAt: Date | string;
    deleted?: boolean;
  }) {
    const sourceKey = this.drawerExpenseSourceKey(opts.id);
    const amount = Math.round(num(opts.amount) * 100) / 100;
    const paidFrom = opts.paidFrom === "external" ? "external" : "drawer";
    if (opts.deleted || paidFrom !== "drawer" || amount <= 0) {
      await this.softDeleteBySourceKey(sourceKey);
      return { ok: true, synced: false };
    }

    const spentAt =
      opts.spentAt instanceof Date ? opts.spentAt : new Date(opts.spentAt);
    const entryDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(spentAt);

    await this.upsertAutoLine({
      sourceKey,
      entryDate,
      direction: "out",
      kind: "expense",
      branchId: opts.branchId ?? null,
      amount,
      description:
        (opts.description || "").trim() ||
        opts.categoryName ||
        "จ่ายจากลิ้นชัก",
      note: drawerDetailNote(opts.note, opts.description),
    });
    return { ok: true, synced: true };
  }

  /** ลบรายการ auto ที่ไม่ควรมีแล้ว (เช่น ไม่มียอดขายสาขานั้น) — ไม่แตะรายการ import */
  private async pruneAutoForDay(day: string, keepKeys: Set<string>) {
    const rows = await this.database.db
      .select({ id: pg.cashBookEntries.id, sourceKey: pg.cashBookEntries.sourceKey })
      .from(pg.cashBookEntries)
      .where(
        and(
          eq(pg.cashBookEntries.entryDate, day),
          isNull(pg.cashBookEntries.deletedAt),
          sql`${pg.cashBookEntries.sourceKey} LIKE 'auto:%'`,
        ),
      );

    for (const row of rows) {
      if (!row.sourceKey || keepKeys.has(row.sourceKey)) continue;
      await this.database.db
        .update(pg.cashBookEntries)
        .set({ deletedAt: now(), updatedAt: now() })
        .where(eq(pg.cashBookEntries.id, row.id));
    }
  }

  /** สร้าง/อัปเดตรายการอัตโนมัติของวันนั้น */
  async ensureAutoForDay(day: string) {
    if (!isIsoDay(day)) throw new BadRequestException("วันที่ไม่ถูกต้อง");
    if (day > bangkokToday()) return { day, upserted: 0 };

    const [branches, sales, staffPay, drawerExpenses] = await Promise.all([
      this.rentBranches(),
      this.salesByBranchForDay(day),
      this.staffPayForDay(day),
      this.drawerExpensesForDay(day),
    ]);

    const lines = this.buildAutoLines({
      day,
      branches,
      sales,
      staffPay,
      drawerExpenses,
    });
    for (const line of lines) await this.upsertAutoLine(line);
    await this.pruneAutoForDay(day, new Set(lines.map((l) => l.sourceKey)));
    return { day, upserted: lines.length };
  }

  async ensureAutoForMonth(month: string) {
    if (!isIsoMonth(month)) throw new BadRequestException("เดือนไม่ถูกต้อง");
    const endDay = lastAutoDayInMonth(month);
    if (endDay <= 0) return { month, days: 0 };

    const [y, m] = month.split("-").map(Number);
    const [branches, report] = await Promise.all([
      this.rentBranches(),
      this.shifts.commissionReport({ year: y!, month: m! }),
    ]);

    const staffByDay = new Map<
      string,
      Array<{
        staffId: string;
        staffName: string;
        wage: number;
        commission: number;
        amount: number;
        note?: string | null;
      }>
    >();
    for (const person of report.people) {
      for (const d of person.days) {
        const amount = Math.round((d.wage + d.commission) * 100) / 100;
        if (amount <= 0) continue;
        if (!staffByDay.has(d.date)) staffByDay.set(d.date, []);
        staffByDay.get(d.date)!.push({
          staffId: person.staffId,
          staffName: person.staffName,
          wage: d.wage,
          commission: d.commission,
          amount,
        });
      }
    }

    const from = `${month}-01`;
    const to = `${month}-${String(endDay).padStart(2, "0")}`;
    const start = new Date(`${from}T00:00:00+07:00`);
    const end = new Date(`${to}T23:59:59.999+07:00`);
    const dayFmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });

    // ยอดขายรวมต่อสาขาต่อวัน — สำหรับค่าแรงก่อนขึ้นระบบ
    const branchDaySales = new Map<string, Map<string, number>>();
    const branchSaleRows = await this.database.db
      .select({
        createdAt: pg.sales.createdAt,
        branchId: pg.sales.branchId,
        total: pg.sales.total,
      })
      .from(pg.sales)
      .where(
        and(
          eq(pg.sales.status, "completed"),
          gte(pg.sales.createdAt, start),
          lte(pg.sales.createdAt, end),
        ),
      );
    for (const row of branchSaleRows) {
      const day = dayFmt.format(row.createdAt);
      if (!branchDaySales.has(day)) branchDaySales.set(day, new Map());
      const map = branchDaySales.get(day)!;
      map.set(
        row.branchId,
        Math.round((num(map.get(row.branchId)) + num(row.total)) * 100) / 100,
      );
    }

    const staffCfgCache = new Map<
      string,
      Awaited<ReturnType<CashBookService["loadStaffPayConfig"]>>
    >();
    for (const rule of PRE_SYSTEM_BRANCH_STAFF) {
      if (!staffCfgCache.has(rule.staffId)) {
        staffCfgCache.set(
          rule.staffId,
          await this.loadStaffPayConfig(rule.staffId),
        );
      }
    }

    for (let d = 1; d <= endDay; d++) {
      const day = `${month}-${String(d).padStart(2, "0")}`;
      const existing = staffByDay.get(day) ?? [];
      const paid = new Set(existing.map((p) => p.staffId));
      for (const rule of PRE_SYSTEM_BRANCH_STAFF) {
        if (day < rule.fromDay || day > rule.untilDay) continue;
        if (paid.has(rule.staffId)) continue;
        const daySales = branchDaySales.get(day)?.get(rule.branchId) ?? 0;
        if (daySales <= 0) continue;
        const cfg = staffCfgCache.get(rule.staffId);
        if (!cfg) continue;
        const wage = isBangkokSunday(day) ? 800 : cfg.dailyWage;
        const commission = calcDailyCommission(daySales, {
          enabled: cfg.enabled,
          startSales: cfg.startSales,
          stepSales: cfg.stepSales,
          amountPerStep: cfg.amountPerStep,
        }).amount;
        const amount = Math.round((wage + commission) * 100) / 100;
        if (amount <= 0) continue;
        existing.push({
          staffId: cfg.id,
          staffName: cfg.name,
          wage,
          commission,
          amount,
          note: `ก่อนขึ้นระบบ · ยอดขายสาขา ${daySales.toFixed(2)}`,
        });
        paid.add(rule.staffId);
      }
      if (existing.length) staffByDay.set(day, existing);
    }

    const saleRows = await this.database.db
      .select({
        createdAt: pg.sales.createdAt,
        branchId: pg.sales.branchId,
        branchName: pg.branches.name,
        method: pg.salePayments.method,
        amount: pg.salePayments.amount,
        saleId: pg.sales.id,
      })
      .from(pg.salePayments)
      .innerJoin(pg.sales, eq(pg.salePayments.saleId, pg.sales.id))
      .leftJoin(pg.branches, eq(pg.sales.branchId, pg.branches.id))
      .where(
        and(
          eq(pg.sales.status, "completed"),
          gte(pg.sales.createdAt, start),
          lte(pg.sales.createdAt, end),
        ),
      );

    type SaleAgg = {
      branchId: string;
      branchName: string;
      cash: number;
      transfer: number;
      government: number;
      billIds: Set<string>;
    };
    const salesByDay = new Map<string, Map<string, SaleAgg>>();
    for (const row of saleRows) {
      const day = dayFmt.format(row.createdAt);
      if (!salesByDay.has(day)) salesByDay.set(day, new Map());
      const map = salesByDay.get(day)!;
      const cur = map.get(row.branchId) ?? {
        branchId: row.branchId,
        branchName: row.branchName ?? row.branchId,
        cash: 0,
        transfer: 0,
        government: 0,
        billIds: new Set<string>(),
      };
      const amount = num(row.amount);
      if (row.method === "cash") cur.cash += amount;
      else if (row.method === "transfer") cur.transfer += amount;
      else if (row.method === "government") cur.government += amount;
      cur.billIds.add(row.saleId);
      map.set(row.branchId, cur);
    }

    // จ่ายจากลิ้นชักทั้งเดือน — จัดกลุ่มตามวัน
    const drawerByDay = new Map<
      string,
      Array<{
        id: string;
        branchId: string | null;
        amount: number;
        description: string;
        note: string | null;
      }>
    >();
    const drawerRows = await this.database.db
      .select({
        id: pg.expenses.id,
        branchId: pg.expenses.branchId,
        amount: pg.expenses.amount,
        description: pg.expenses.description,
        note: pg.expenses.note,
        categoryName: pg.expenseCategories.name,
        spentAt: pg.expenses.spentAt,
      })
      .from(pg.expenses)
      .leftJoin(
        pg.expenseCategories,
        eq(pg.expenses.categoryId, pg.expenseCategories.id),
      )
      .where(
        and(
          isNull(pg.expenses.deletedAt),
          eq(pg.expenses.paidFrom, "drawer"),
          gte(pg.expenses.spentAt, start),
          lte(pg.expenses.spentAt, end),
        ),
      );
    for (const r of drawerRows) {
      const day = dayFmt.format(r.spentAt);
      const amount = Math.round(num(r.amount) * 100) / 100;
      if (amount <= 0) continue;
      if (!drawerByDay.has(day)) drawerByDay.set(day, []);
      drawerByDay.get(day)!.push({
        id: r.id,
        branchId: r.branchId,
        amount,
        description:
          (r.description || "").trim() ||
          r.categoryName ||
          "จ่ายจากลิ้นชัก",
        note: drawerDetailNote(r.note, r.description),
      });
    }

    for (let d = 1; d <= endDay; d++) {
      const day = `${month}-${String(d).padStart(2, "0")}`;
      const sales = [...(salesByDay.get(day)?.values() ?? [])].map((s) => ({
        branchId: s.branchId,
        branchName: s.branchName,
        cash: Math.round(s.cash * 100) / 100,
        transfer: Math.round(s.transfer * 100) / 100,
        government: Math.round(s.government * 100) / 100,
        amount: Math.round((s.cash + s.transfer + s.government) * 100) / 100,
        billCount: s.billIds.size,
      }));
      const lines = this.buildAutoLines({
        day,
        branches,
        sales,
        staffPay: staffByDay.get(day) ?? [],
        drawerExpenses: drawerByDay.get(day) ?? [],
      });
      for (const line of lines) await this.upsertAutoLine(line);
      await this.pruneAutoForDay(day, new Set(lines.map((l) => l.sourceKey)));
    }

    return { month, days: endDay };
  }

  async listDay(day: string) {
    const entryDate = day || bangkokToday();
    if (!isIsoDay(entryDate)) throw new BadRequestException("วันที่ไม่ถูกต้อง");

    await this.ensureAutoForDay(entryDate);

    const rows = await this.database.db
      .select({
        entry: pg.cashBookEntries,
        branchName: pg.branches.name,
        categoryName: pg.expenseCategories.name,
      })
      .from(pg.cashBookEntries)
      .leftJoin(pg.branches, eq(pg.cashBookEntries.branchId, pg.branches.id))
      .leftJoin(
        pg.expenseCategories,
        eq(pg.cashBookEntries.categoryId, pg.expenseCategories.id),
      )
      .where(
        and(
          eq(pg.cashBookEntries.entryDate, entryDate),
          isNull(pg.cashBookEntries.deletedAt),
        ),
      )
      .orderBy(asc(pg.cashBookEntries.updatedAt), asc(pg.cashBookEntries.id));

    const entries = rows.map((r) =>
      this.toRecord(r.entry, {
        branchName: r.branchName,
        categoryName: r.categoryName,
      }),
    );
    const income = entries
      .filter((e) => e.direction === "in")
      .reduce((s, e) => s + e.amount, 0);
    const expense = entries
      .filter((e) => e.direction === "out")
      .reduce((s, e) => s + e.amount, 0);
    return {
      day: entryDate,
      entries,
      summary: {
        income: Math.round(income * 100) / 100,
        expense: Math.round(expense * 100) / 100,
        net: Math.round((income - expense) * 100) / 100,
        count: entries.length,
      },
    };
  }

  async monthReport(month: string): Promise<CashBookMonthReport> {
    const m = month || bangkokToday().slice(0, 7);
    if (!isIsoMonth(m)) throw new BadRequestException("เดือนไม่ถูกต้อง");

    await this.ensureAutoForMonth(m);

    const from = `${m}-01`;
    const to = `${m}-${String(daysInMonth(m)).padStart(2, "0")}`;

    const rows = await this.database.db
      .select({
        entryDate: pg.cashBookEntries.entryDate,
        direction: pg.cashBookEntries.direction,
        kind: pg.cashBookEntries.kind,
        branchId: pg.cashBookEntries.branchId,
        branchName: pg.branches.name,
        description: pg.cashBookEntries.description,
        sourceKey: pg.cashBookEntries.sourceKey,
        amount: sql<string>`sum(${pg.cashBookEntries.amount})`,
        count: sql<number>`count(*)::int`,
      })
      .from(pg.cashBookEntries)
      .leftJoin(pg.branches, eq(pg.cashBookEntries.branchId, pg.branches.id))
      .where(
        and(
          isNull(pg.cashBookEntries.deletedAt),
          gte(pg.cashBookEntries.entryDate, from),
          lte(pg.cashBookEntries.entryDate, to),
        ),
      )
      .groupBy(
        pg.cashBookEntries.entryDate,
        pg.cashBookEntries.direction,
        pg.cashBookEntries.kind,
        pg.cashBookEntries.branchId,
        pg.branches.name,
        pg.cashBookEntries.description,
        pg.cashBookEntries.sourceKey,
      );

    const byDay = new Map<string, CashBookDaySummary>();
    const branchMap = new Map<string, string>();
    const rentByBranchMap = new Map<string, { branchId: string; branchName: string; amount: number }>();
    let bucketRent = 0;
    let bucketWage = 0;
    let bucketGoods = 0;
    let bucketRoutine = 0;
    let bucketDrawer = 0;
    let bucketManual = 0;
    let bucketOtherIn = 0;
    let cashSales = 0;
    let transferSales = 0;
    let governmentSales = 0;
    let loanIn = 0;
    let loanOut = 0;
    let loanBroughtForward = 0;
    const loanByPersonMap = new Map<string, LoanPersonBucket>();

    const touchLoanPerson = (personOrDesc: string, asPerson = false) => {
      const person = asPerson
        ? personOrDesc
        : loanPersonFromDescription(personOrDesc);
      const cur =
        loanByPersonMap.get(person) ?? emptyLoanPersonBucket(person);
      loanByPersonMap.set(person, cur);
      return cur;
    };

    // รายการยืม/คืนถึงสิ้นเดือนที่ดู — คำนวณรวมต้นเดือน + แตกดูรายวัน
    const loanDetailRows = await this.database.db
      .select({
        entryDate: pg.cashBookEntries.entryDate,
        direction: pg.cashBookEntries.direction,
        description: pg.cashBookEntries.description,
        amount: sql<string>`sum(${pg.cashBookEntries.amount})`,
      })
      .from(pg.cashBookEntries)
      .where(
        and(
          isNull(pg.cashBookEntries.deletedAt),
          eq(pg.cashBookEntries.kind, "loan"),
          lte(pg.cashBookEntries.entryDate, to),
        ),
      )
      .groupBy(
        pg.cashBookEntries.entryDate,
        pg.cashBookEntries.direction,
        pg.cashBookEntries.description,
      )
      .orderBy(asc(pg.cashBookEntries.entryDate));

    type LoanLine = {
      day: string;
      person: string;
      direction: "in" | "out";
      amount: number;
      description: string;
      prior: boolean;
    };
    const loanLines: LoanLine[] = [];

    for (const r of loanDetailRows) {
      const desc = r.description ?? "";
      if (isLoanCarryDescription(desc)) continue;
      const amount = Math.round(num(r.amount) * 100) / 100;
      if (!(amount > 0)) continue;
      const direction = r.direction === "out" ? "out" : "in";
      const person = loanPersonFromDescription(desc);
      const prior = r.entryDate < from;
      const bucket = touchLoanPerson(person, true);
      if (prior) {
        if (direction === "in") bucket.loanOpening += amount;
        else bucket.loanOpening -= amount;
      }
      // แตกดูเฉพาะรายการในเดือน — ของก่อนหน้าอยู่ในคอลัมน์รวมแล้ว ไม่ยัดลงรายการ
      if (!prior) {
        loanLines.push({
          day: r.entryDate,
          person,
          direction,
          amount,
          description: desc.trim() || (direction === "in" ? "ยืม" : "คืน"),
          prior: false,
        });
      }
    }

    for (const r of rows) {
      const cur = byDay.get(r.entryDate) ?? {
        day: r.entryDate,
        income: 0,
        sales: 0,
        otherIncome: 0,
        expense: 0,
        net: 0,
        count: 0,
        salesByBranch: [],
      };
      const amount = Math.round(num(r.amount) * 100) / 100;
      const count = Number(r.count) || 0;
      const key = r.sourceKey ?? "";
      const desc = r.description ?? "";

      if (r.direction === "in") {
        cur.income += amount;
        if (r.kind === "sale" && r.branchId) {
          cur.sales += amount;
          const name = r.branchName ?? r.branchId;
          branchMap.set(r.branchId, name);
          let existing = cur.salesByBranch.find((b) => b.branchId === r.branchId);
          if (!existing) {
            existing = {
              branchId: r.branchId,
              branchName: name,
              cash: 0,
              transfer: 0,
              government: 0,
              transferBills: 0,
              amount: 0,
            };
            cur.salesByBranch.push(existing);
          }
          if (key.includes(":cash:") || desc === "เงินสด") {
            existing.cash += amount;
            cashSales += amount;
          } else if (
            key.includes(":gov:") ||
            desc === "สวัสดิการ" ||
            desc.startsWith("เงินสวัสดิการ") ||
            desc.includes("เงินรัฐ")
          ) {
            existing.government += amount;
            governmentSales += amount;
          } else if (
            key.includes(":xfer:") ||
            desc === "เงินโอน" ||
            desc.startsWith("เงินโอน")
          ) {
            existing.transfer += amount;
            transferSales += amount;
          } else {
            existing.cash += amount;
            cashSales += amount;
          }
          existing.amount = Math.round(
            (existing.cash + existing.transfer + existing.government) * 100,
          ) / 100;
          existing.cash = Math.round(existing.cash * 100) / 100;
          existing.transfer = Math.round(existing.transfer * 100) / 100;
          existing.government = Math.round(existing.government * 100) / 100;
        } else {
          cur.otherIncome += amount;
          if (r.kind === "loan") {
            // ยอดยกมา = สุทธิต้นเดือนจากสมุด ไม่ใช่ยืมใคร และไม่แยกคน
            if (isLoanCarryDescription(desc)) {
              loanBroughtForward += amount;
            } else {
              loanIn += amount;
              touchLoanPerson(desc).loanIn += amount;
            }
          } else bucketOtherIn += amount;
        }
      } else {
        cur.expense += amount;
        if (r.kind === "loan") {
          loanOut += amount;
          if (!isLoanCarryDescription(desc)) {
            touchLoanPerson(desc).loanOut += amount;
          }
        }
        if (key.startsWith("auto:rent:")) {
          bucketRent += amount;
          const bid = r.branchId ?? "unknown";
          const bname = r.branchName ?? bid;
          const rb = rentByBranchMap.get(bid) ?? {
            branchId: bid,
            branchName: bname,
            amount: 0,
          };
          rb.amount = Math.round((rb.amount + amount) * 100) / 100;
          rentByBranchMap.set(bid, rb);
        } else if (
          key.startsWith("auto:staff:") ||
          key.startsWith("auto:owner:") ||
          key.startsWith("auto:flex:ad-wage:")
        ) {
          bucketWage += amount;
        } else if (key.startsWith("auto:drawer-exp:")) {
          bucketDrawer += amount;
        } else if (key.startsWith("import:")) {
          bucketGoods += amount;
        } else if (key.startsWith("auto:flex:school:")) {
          bucketRoutine += amount;
        } else if (!key && r.kind !== "loan") {
          // กรอกเอง → นับในวัตถุดิบด้วย (สรุปกลุ่มจ่าย)
          bucketGoods += amount;
          bucketManual += amount;
        }
      }
      cur.count += count;
      cur.net = Math.round((cur.income - cur.expense) * 100) / 100;
      byDay.set(r.entryDate, cur);
    }

    // เติมสาขาที่เปิดแล้ว แม้วันนั้นยอด 0
    const rentBranches = await this.rentBranches();
    for (const b of rentBranches) branchMap.set(b.id, b.name);

    const days = [...byDay.values()]
      .map((d) => ({
        ...d,
        income: Math.round(d.income * 100) / 100,
        sales: Math.round(d.sales * 100) / 100,
        otherIncome: Math.round(d.otherIncome * 100) / 100,
        expense: Math.round(d.expense * 100) / 100,
        salesByBranch: [...d.salesByBranch].sort((a, b) =>
          a.branchName.localeCompare(b.branchName, "th"),
        ),
      }))
      .sort((a, b) => b.day.localeCompare(a.day));

    const transferBillMap = await this.transferBillsByDayBranch(m);
    let transferBillsTotal = 0;
    for (const d of days) {
      for (const b of d.salesByBranch) {
        const n = transferBillMap.get(`${d.day}:${b.branchId}`) ?? 0;
        b.transferBills = n;
        transferBillsTotal += n;
      }
    }

    const income = days.reduce((s, d) => s + d.income, 0);
    const sales = days.reduce((s, d) => s + d.sales, 0);
    const otherIncome = days.reduce((s, d) => s + d.otherIncome, 0);
    const expense = days.reduce((s, d) => s + d.expense, 0);

    // รายการ "ยอดยกมา" ในสมุด — เก็บไว้โชว์แยก ไม่เอามาเป็นค้างยืม
    loanBroughtForward = Math.round(loanBroughtForward * 100) / 100;

    const loanByPerson = [...loanByPersonMap.values()]
      .map((p) => {
        const opening = Math.round(p.loanOpening * 100) / 100;
        const inn = Math.round(p.loanIn * 100) / 100;
        const out = Math.round(p.loanOut * 100) / 100;
        return {
          person: p.person,
          loanOpening: opening,
          loanIn: inn,
          loanOut: out,
          loanDue: Math.round((opening + inn - out) * 100) / 100,
        };
      })
      .filter(
        (p) =>
          p.loanOpening !== 0 ||
          p.loanIn !== 0 ||
          p.loanOut !== 0 ||
          p.loanDue !== 0,
      )
      .sort((a, b) => {
        if (a.person === "ไม่ระบุ") return 1;
        if (b.person === "ไม่ระบุ") return -1;
        return a.person.localeCompare(b.person, "th");
      });

    const loanOpening =
      Math.round(
        loanByPerson.reduce((s, p) => s + p.loanOpening, 0) * 100,
      ) / 100;
    const loanDue =
      Math.round((loanOpening + loanIn - loanOut) * 100) / 100;

    return {
      month: m,
      branches: [...branchMap.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name, "th")),
      summary: {
        income: Math.round(income * 100) / 100,
        sales: Math.round(sales * 100) / 100,
        otherIncome: Math.round(otherIncome * 100) / 100,
        expense: Math.round(expense * 100) / 100,
        net: Math.round((income - expense) * 100) / 100,
        count: days.reduce((s, d) => s + d.count, 0),
      },
      buckets: {
        rent: Math.round(bucketRent * 100) / 100,
        rentByBranch: [...rentByBranchMap.values()].sort((a, b) =>
          a.branchName.localeCompare(b.branchName, "th"),
        ),
        wage: Math.round(bucketWage * 100) / 100,
        goods: Math.round(bucketGoods * 100) / 100,
        routine: Math.round(bucketRoutine * 100) / 100,
        drawer: Math.round(bucketDrawer * 100) / 100,
        manual: Math.round(bucketManual * 100) / 100,
        cashSales: Math.round(cashSales * 100) / 100,
        transferSales: Math.round(transferSales * 100) / 100,
        transferBills: transferBillsTotal,
        governmentSales: Math.round(governmentSales * 100) / 100,
        otherIn: Math.round(bucketOtherIn * 100) / 100,
        loanIn: Math.round(loanIn * 100) / 100,
        loanOut: Math.round(loanOut * 100) / 100,
        loanBroughtForward,
        loanOpening,
        loanDue,
        loanByPerson,
        loanLines,
      },
      days,
    };
  }

  async listDescriptions() {
    const rows = await this.database.db
      .select({
        description: pg.cashBookEntries.description,
        count: sql<number>`count(*)::int`,
        lastDate: sql<string>`max(${pg.cashBookEntries.entryDate})`,
      })
      .from(pg.cashBookEntries)
      .where(
        and(
          isNull(pg.cashBookEntries.deletedAt),
          sql`coalesce(trim(${pg.cashBookEntries.description}), '') <> ''`,
          sql`(
            ${pg.cashBookEntries.sourceKey} IS NULL
            OR ${pg.cashBookEntries.sourceKey} LIKE 'import:%'
            OR ${pg.cashBookEntries.sourceKey} LIKE 'auto:staff:%'
            OR ${pg.cashBookEntries.sourceKey} LIKE 'auto:owner:%'
            OR ${pg.cashBookEntries.sourceKey} LIKE 'auto:rent:%'
            OR ${pg.cashBookEntries.sourceKey} LIKE 'auto:flex:%'
          )`,
        ),
      )
      .groupBy(pg.cashBookEntries.description)
      .orderBy(
        sql`count(*) DESC`,
        sql`max(${pg.cashBookEntries.entryDate}) DESC`,
      )
      .limit(120);

    const descriptions = [
      "ยืมจากเจ้าของ (ปอ)",
      "คืนเจ้าของ (ปอ)",
      ...rows.map((r) => (r.description ?? "").trim()).filter(Boolean),
    ];
    // unique keep order
    const seen = new Set<string>();
    const unique = descriptions.filter((d) => {
      if (seen.has(d)) return false;
      seen.add(d);
      return true;
    });

    return { descriptions: unique.slice(0, 120) };
  }

  async create(dto: UpsertCashBookEntryDto) {
    const amount = this.validateDto(dto);
    const id = `cbe-${randomUUID().slice(0, 10)}`;
    await this.database.db.insert(pg.cashBookEntries).values({
      id,
      entryDate: dto.entryDate,
      direction: dto.direction,
      kind: dto.kind,
      branchId: dto.branchId?.trim() || null,
      categoryId: dto.categoryId?.trim() || null,
      amount: String(amount),
      description: dto.description?.trim() || null,
      note: dto.note?.trim() || null,
      sourceKey: null,
      updatedAt: now(),
      deletedAt: null,
    });
    return this.get(id);
  }

  async get(id: string) {
    const rows = await this.database.db
      .select({
        entry: pg.cashBookEntries,
        branchName: pg.branches.name,
        categoryName: pg.expenseCategories.name,
      })
      .from(pg.cashBookEntries)
      .leftJoin(pg.branches, eq(pg.cashBookEntries.branchId, pg.branches.id))
      .leftJoin(
        pg.expenseCategories,
        eq(pg.cashBookEntries.categoryId, pg.expenseCategories.id),
      )
      .where(
        and(eq(pg.cashBookEntries.id, id), isNull(pg.cashBookEntries.deletedAt)),
      )
      .limit(1);
    if (!rows[0]) throw new NotFoundException("ไม่พบรายการ");
    return this.toRecord(rows[0].entry, {
      branchName: rows[0].branchName,
      categoryName: rows[0].categoryName,
    });
  }

  async update(id: string, dto: Partial<UpsertCashBookEntryDto>) {
    const current = await this.get(id);
    if (this.isSystemLocked(current.sourceKey)) {
      throw new BadRequestException("รายการอัตโนมัติจากระบบแก้ไขไม่ได้");
    }
    const next: UpsertCashBookEntryDto = {
      entryDate: dto.entryDate ?? current.entryDate,
      direction: dto.direction ?? current.direction,
      kind: dto.kind ?? current.kind,
      branchId: dto.branchId !== undefined ? dto.branchId : current.branchId,
      categoryId:
        dto.categoryId !== undefined ? dto.categoryId : current.categoryId,
      amount: dto.amount ?? current.amount,
      description:
        dto.description !== undefined ? dto.description : current.description,
      note: dto.note !== undefined ? dto.note : current.note,
    };
    const amount = this.validateDto(next);
    await this.database.db
      .update(pg.cashBookEntries)
      .set({
        entryDate: next.entryDate,
        direction: next.direction,
        kind: next.kind,
        branchId: next.branchId?.trim() || null,
        categoryId: next.categoryId?.trim() || null,
        amount: String(amount),
        description: next.description?.trim() || null,
        note: next.note?.trim() || null,
        updatedAt: now(),
      })
      .where(eq(pg.cashBookEntries.id, id));
    return this.get(id);
  }

  async remove(id: string) {
    const current = await this.get(id);
    if (this.isSystemLocked(current.sourceKey)) {
      throw new BadRequestException("รายการอัตโนมัติจากระบบลบไม่ได้");
    }
    await this.database.db
      .update(pg.cashBookEntries)
      .set({ deletedAt: now(), updatedAt: now() })
      .where(eq(pg.cashBookEntries.id, id));
    return { ok: true };
  }

  /** ล็อกเฉพาะออโต้ระบบ (ยอดขาย/ค่าแรง/ค่าเช่า/ลิ้นชัก) — ชีท + ประจำแก้ได้ */
  private isSystemLocked(sourceKey: string | null | undefined) {
    if (!sourceKey) return false;
    if (sourceKey.startsWith("import:")) return false;
    if (sourceKey.startsWith("auto:flex:")) return false;
    return true;
  }

  private isWageSourceKey(sourceKey: string | null | undefined) {
    const key = String(sourceKey ?? "");
    return (
      key.startsWith("auto:staff:") ||
      key.startsWith("auto:owner:") ||
      key.startsWith("auto:flex:ad-wage:")
    );
  }

  private isRentSourceKey(sourceKey: string | null | undefined) {
    return String(sourceKey ?? "").startsWith("auto:rent:");
  }

  private isCashSaleDesc(desc: string, key: string) {
    return key.includes(":cash:") || desc === "เงินสด";
  }

  private isTransferSaleDesc(desc: string, key: string) {
    return (
      key.includes(":xfer:") ||
      desc === "เงินโอน" ||
      desc.startsWith("เงินโอน")
    );
  }

  private isGovSaleDesc(desc: string, key: string) {
    return (
      key.includes(":gov:") ||
      desc === "สวัสดิการ" ||
      desc.startsWith("เงินสวัสดิการ") ||
      desc.includes("เงินรัฐ")
    );
  }

  private async loadReconcileRow(day: string) {
    const rows = await this.database.db
      .select()
      .from(pg.cashReconciles)
      .where(
        and(eq(pg.cashReconciles.day, day), isNull(pg.cashReconciles.deletedAt)),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  private parseBranchAmountMap(raw: string | null | undefined) {
    const out = new Map<string, number>();
    if (!raw) return out;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return out;
      for (const [k, v] of Object.entries(parsed)) {
        const id = String(k || "").trim();
        const amount = Math.round(num(v) * 100) / 100;
        if (!id || !(amount >= 0)) continue;
        out.set(id, amount);
      }
    } catch {
      /* ignore */
    }
    return out;
  }

  private serializeBranchAmountMap(map: Map<string, number>) {
    const obj: Record<string, number> = {};
    for (const [id, amount] of map) {
      if (amount > 0) obj[id] = Math.round(amount * 100) / 100;
    }
    return Object.keys(obj).length ? JSON.stringify(obj) : null;
  }

  private sumBranchAmountMap(map: Map<string, number>) {
    return (
      Math.round([...map.values()].reduce((s, n) => s + n, 0) * 100) / 100
    );
  }

  private parseBranchAmountRows(
    rows: Array<{ branchId?: string; amount?: number }> | undefined,
    branchIds: Set<string>,
    label: string,
  ) {
    const map = new Map<string, number>();
    if (!Array.isArray(rows)) return map;
    for (const row of rows) {
      const branchId = String(row?.branchId ?? "").trim();
      const amount = Math.round(num(row?.amount) * 100) / 100;
      if (!branchId || !branchIds.has(branchId)) continue;
      if (!(amount >= 0) || !Number.isFinite(amount)) {
        throw new BadRequestException(`${label}ไม่ถูกต้อง`);
      }
      if (amount > 0) map.set(branchId, amount);
    }
    return map;
  }

  private branchIdFromSaleKey(sourceKey: string) {
    // auto:sale:cash:{day}:{branchId}
    const m = /^auto:sale:(?:cash|xfer|gov):[^:]+:(.+)$/.exec(sourceKey);
    return m?.[1]?.trim() || null;
  }

  /** กะของวันนั้น: ปิดแล้วใช้เวลาปิด · ยังเปิดใช้เวลาเปิด */
  private shiftsOnBusinessDay(from: Date, to: Date) {
    return or(
      and(
        eq(pg.shifts.status, "closed"),
        gte(pg.shifts.closedAt, from),
        lte(pg.shifts.closedAt, to),
      ),
      and(
        ne(pg.shifts.status, "closed"),
        gte(pg.shifts.openedAt, from),
        lte(pg.shifts.openedAt, to),
      ),
      and(
        eq(pg.shifts.status, "closed"),
        isNull(pg.shifts.closedAt),
        gte(pg.shifts.openedAt, from),
        lte(pg.shifts.openedAt, to),
      ),
    );
  }

  /**
   * ข้อเท็จจริงจากรอบของวันนั้น (Asia/Bangkok ตามวันปิด ถ้าปิดแล้ว)
   * - closeCash ของกะที่ปิดในวันนั้น
   * - staffId ที่เปิดรอบ + สาขาที่เปิด (ปิดแล้วทับเปิดค้าง)
   */
  private async loadShiftReconcileFactsForDay(day: string) {
    const from = new Date(`${day}T00:00:00+07:00`);
    const to = new Date(`${day}T23:59:59.999+07:00`);
    const rows = await this.database.db
      .select({
        branchId: pg.shifts.branchId,
        staffId: pg.shifts.staffId,
        status: pg.shifts.status,
        closeCash: pg.shifts.closeCash,
      })
      .from(pg.shifts)
      .where(this.shiftsOnBusinessDay(from, to));
    const byBranch = new Map<string, number>();
    const staffIds = new Set<string>();
    const staffBranch = new Map<string, string>();
    for (const r of rows) {
      const sid = (r.staffId ?? "").trim();
      if (sid) {
        staffIds.add(sid);
        // กะปิดทับสาขา — ถ้ายังไม่มี หรือรอบนี้ปิดแล้ว
        if (r.status === "closed" || !staffBranch.has(sid)) {
          staffBranch.set(sid, r.branchId);
        }
      }
      if (r.status !== "closed" || r.closeCash == null) continue;
      const amount = Math.round(num(r.closeCash) * 100) / 100;
      if (!(amount >= 0)) continue;
      byBranch.set(
        r.branchId,
        Math.round(((byBranch.get(r.branchId) ?? 0) + amount) * 100) / 100,
      );
    }
    const total =
      Math.round([...byBranch.values()].reduce((s, n) => s + n, 0) * 100) /
      100;
    return { total, byBranch, staffIds, staffBranch };
  }

  /**
   * ค่าแรง+คอมเฉพาะพนักงานที่เปิดรอบ (auto:staff:{day}:{staffId})
   * แยกสาขาตามรอบที่เปิด
   */
  private async loadOpenedStaffWage(
    day: string,
    staffIds: Set<string>,
    staffBranch: Map<string, string>,
  ) {
    const byBranch = new Map<string, number>();
    if (!staffIds.size) return { total: 0, byBranch };
    const rows = await this.database.db
      .select({
        amount: pg.cashBookEntries.amount,
        sourceKey: pg.cashBookEntries.sourceKey,
      })
      .from(pg.cashBookEntries)
      .where(
        and(
          isNull(pg.cashBookEntries.deletedAt),
          eq(pg.cashBookEntries.entryDate, day),
          eq(pg.cashBookEntries.direction, "out"),
          sql`${pg.cashBookEntries.sourceKey} LIKE ${`auto:staff:${day}:%`}`,
        ),
      );
    let total = 0;
    const prefix = `auto:staff:${day}:`;
    for (const r of rows) {
      const key = r.sourceKey ?? "";
      if (!key.startsWith(prefix)) continue;
      const staffId = key.slice(prefix.length).trim();
      if (!staffId || !staffIds.has(staffId)) continue;
      const amount = Math.round(num(r.amount) * 100) / 100;
      total += amount;
      const bid = staffBranch.get(staffId);
      if (bid) {
        byBranch.set(
          bid,
          Math.round(((byBranch.get(bid) ?? 0) + amount) * 100) / 100,
        );
      }
    }
    return { total: Math.round(total * 100) / 100, byBranch };
  }

  /** สรุปตัวเลขระบบสำหรับเทียบเงิน ต้นเดือน → วันนั้น */
  private async buildReconcileSystem(day: string) {
    const month = day.slice(0, 7);
    const monthStart = `${month}-01`;
    const rows = await this.database.db
      .select({
        entryDate: pg.cashBookEntries.entryDate,
        direction: pg.cashBookEntries.direction,
        kind: pg.cashBookEntries.kind,
        branchId: pg.cashBookEntries.branchId,
        amount: pg.cashBookEntries.amount,
        description: pg.cashBookEntries.description,
        sourceKey: pg.cashBookEntries.sourceKey,
      })
      .from(pg.cashBookEntries)
      .where(
        and(
          isNull(pg.cashBookEntries.deletedAt),
          gte(pg.cashBookEntries.entryDate, monthStart),
          lte(pg.cashBookEntries.entryDate, day),
        ),
      );

    let income = 0;
    let expense = 0;
    let rentHeld = 0;
    let rentDay = 0;
    let cashSales = 0;
    let transferSales = 0;
    let governmentSales = 0;
    let wageTotal = 0;
    const cashSalesByBranch = new Map<string, number>();
    const rentDayByBranch = new Map<string, number>();

    for (const r of rows) {
      const amount = Math.round(num(r.amount) * 100) / 100;
      const key = r.sourceKey ?? "";
      const desc = (r.description ?? "").trim();
      const onDay = r.entryDate === day;

      if (r.direction === "in") {
        income += amount;
        if (onDay && r.kind === "sale") {
          if (this.isGovSaleDesc(desc, key)) governmentSales += amount;
          else if (this.isTransferSaleDesc(desc, key)) transferSales += amount;
          else {
            cashSales += amount;
            const bid =
              (r.branchId ?? "").trim() || this.branchIdFromSaleKey(key);
            if (bid) {
              cashSalesByBranch.set(
                bid,
                Math.round(((cashSalesByBranch.get(bid) ?? 0) + amount) * 100) /
                  100,
              );
            }
          }
        }
      } else {
        expense += amount;
        if (this.isRentSourceKey(key)) {
          rentHeld += amount;
          if (onDay) {
            rentDay += amount;
            const bid =
              (r.branchId ?? "").trim() ||
              /^auto:rent:[^:]+:(.+)$/.exec(key)?.[1]?.trim() ||
              "";
            if (bid) {
              rentDayByBranch.set(
                bid,
                Math.round(((rentDayByBranch.get(bid) ?? 0) + amount) * 100) /
                  100,
              );
            }
          }
        }
        if (onDay && this.isWageSourceKey(key)) wageTotal += amount;
      }
    }

    const runningNet = Math.round((income - expense) * 100) / 100;
    rentHeld = Math.round(rentHeld * 100) / 100;
    const systemTarget = Math.round((runningNet + rentHeld) * 100) / 100;
    cashSales = Math.round(cashSales * 100) / 100;
    transferSales = Math.round(transferSales * 100) / 100;
    governmentSales = Math.round(governmentSales * 100) / 100;
    const receivedTotal =
      Math.round((cashSales + transferSales + governmentSales) * 100) / 100;
    wageTotal = Math.round(wageTotal * 100) / 100;
    rentDay = Math.round(rentDay * 100) / 100;

    return {
      cashSales,
      transferSales,
      governmentSales,
      receivedTotal,
      wageTotal,
      rentDay,
      rentHeld,
      runningNet,
      systemTarget,
      cashSalesByBranch,
      rentDayByBranch,
    };
  }

  async reconcileDay(dayRaw: string): Promise<CashReconcileDayReport> {
    const day = dayRaw || bangkokToday();
    if (!isIsoDay(day)) throw new BadRequestException("วันที่ไม่ถูกต้อง");
    await this.ensureAutoForDay(day);

    const saved = await this.loadReconcileRow(day);
    const keptMap = this.parseBranchAmountMap(saved?.staffCashKeptJson);
    let staffCashKept = Math.round(num(saved?.staffCashKept) * 100) / 100;
    if (keptMap.size) staffCashKept = this.sumBranchAmountMap(keptMap);

    const floatMap = this.parseBranchAmountMap(saved?.floatOutsideJson);
    let floatOutside = Math.round(num(saved?.floatOutside) * 100) / 100;
    if (floatMap.size) floatOutside = this.sumBranchAmountMap(floatMap);

    const rentKept = Math.round(num(saved?.rentKept) * 100) / 100;
    const otherKept = Math.round(num(saved?.otherKept) * 100) / 100;

    const countedCash = Math.round(num(saved?.countedCash) * 100) / 100;
    const countedTransfer =
      Math.round(num(saved?.countedTransfer) * 100) / 100;
    const system = await this.buildReconcileSystem(day);
    const branches = await this.activeBranches();
    const shiftFacts = await this.loadShiftReconcileFactsForDay(day);
    const wageOpenedStaff = await this.loadOpenedStaffWage(
      day,
      shiftFacts.staffIds,
      shiftFacts.staffBranch,
    );
    const closeCashCountedByBranch = branches.map((b) => ({
      branchId: b.id,
      branchName: b.name,
      amount: Math.round((shiftFacts.byBranch.get(b.id) ?? 0) * 100) / 100,
    }));
    const wageByBranch = branches.map((b) => ({
      branchId: b.id,
      branchName: b.name,
      amount: Math.round((wageOpenedStaff.byBranch.get(b.id) ?? 0) * 100) / 100,
    }));

    const staffCashKeptByBranch = branches.map((b) => ({
      branchId: b.id,
      branchName: b.name,
      amount: Math.round((keptMap.get(b.id) ?? 0) * 100) / 100,
      cashSales:
        Math.round((shiftFacts.byBranch.get(b.id) ?? 0) * 100) / 100,
    }));
    const floatOutsideByBranch = branches.map((b) => ({
      branchId: b.id,
      branchName: b.name,
      amount: Math.round((floatMap.get(b.id) ?? 0) * 100) / 100,
    }));

    // ข้อ 1: นับปิดรอบ − ค่าแรงคอม(คนเปิดรอบ) − เงินเก็บไว้ — แยกสาขา
    // ไม่ใช้ countedCash ของหน้าเทียบเงิน — นั่นคือยอดเงินจริงในมือ
    const expectedFloatByBranch = branches.map((b) => {
      const close = shiftFacts.byBranch.get(b.id) ?? 0;
      const wage = wageOpenedStaff.byBranch.get(b.id) ?? 0;
      const kept = keptMap.get(b.id) ?? 0;
      return {
        branchId: b.id,
        branchName: b.name,
        closeCash: Math.round(close * 100) / 100,
        wage: Math.round(wage * 100) / 100,
        kept: Math.round(kept * 100) / 100,
        amount: Math.round((close - wage - kept) * 100) / 100,
      };
    });
    const expectedFloat =
      Math.round(
        expectedFloatByBranch.reduce((s, r) => s + r.amount, 0) * 100,
      ) / 100;
    // กองแลกเหรียญนอก ≠ ทอนวันถัดไป — ไม่เทียบกัน
    const floatVariance = 0;
    const rentVariance =
      Math.round((rentKept - system.rentHeld) * 100) / 100;
    const physicalTotal =
      Math.round(
        (countedCash +
          countedTransfer +
          floatOutside +
          rentKept +
          otherKept) *
          100,
      ) / 100;
    const variance =
      Math.round((physicalTotal - system.systemTarget) * 100) / 100;

    const {
      cashSalesByBranch: _byBranch,
      rentDayByBranch: _rentBy,
      ...systemOut
    } = system;

    return {
      day,
      input: {
        staffCashKept,
        staffCashKeptByBranch,
        countedCash,
        countedTransfer,
        floatOutside,
        floatOutsideByBranch,
        rentKept,
        otherKept,
        note: saved?.note ?? null,
        saved: Boolean(saved),
        updatedAt: saved?.updatedAt
          ? new Date(saved.updatedAt).toISOString()
          : null,
      },
      system: {
        ...systemOut,
        wageTotal: wageOpenedStaff.total,
        wageByBranch,
        closeCashCounted: shiftFacts.total,
        closeCashCountedByBranch,
      },
      expectedFloat,
      expectedFloatByBranch,
      floatVariance,
      rentVariance,
      physicalTotal,
      variance,
    };
  }

  async reconcileMonth(monthRaw: string): Promise<CashReconcileMonthReport> {
    const month = monthRaw || bangkokToday().slice(0, 7);
    if (!isIsoMonth(month)) throw new BadRequestException("เดือนไม่ถูกต้อง");
    // ไม่ sync ออโต้ทั้งเดือนที่นี่ — ใช้ข้อมูลสมุดที่มีอยู่แล้ว (กันช้า/502)
    // วันเดียวไป sync ที่ reconcileDay

    const from = `${month}-01`;
    const to = `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
    const today = bangkokToday();
    const lastDay = today.startsWith(month) && today < to ? today : to;

    const savedRows = await this.database.db
      .select()
      .from(pg.cashReconciles)
      .where(
        and(
          isNull(pg.cashReconciles.deletedAt),
          gte(pg.cashReconciles.day, from),
          lte(pg.cashReconciles.day, to),
        ),
      );
    const savedMap = new Map(savedRows.map((r) => [r.day, r]));

    const shiftRows = await this.database.db
      .select({
        openedAt: pg.shifts.openedAt,
        closedAt: pg.shifts.closedAt,
        staffId: pg.shifts.staffId,
        status: pg.shifts.status,
        closeCash: pg.shifts.closeCash,
      })
      .from(pg.shifts)
      .where(
        this.shiftsOnBusinessDay(
          new Date(`${from}T00:00:00+07:00`),
          new Date(`${to}T23:59:59.999+07:00`),
        ),
      );
    const closeCashByDay = new Map<string, number>();
    const openedStaffByDay = new Map<string, Set<string>>();
    const dayFmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    for (const r of shiftRows) {
      const d = dayFmt.format(
        r.status === "closed" && r.closedAt ? r.closedAt : r.openedAt,
      );
      if (d < from || d > to) continue;
      const sid = (r.staffId ?? "").trim();
      if (sid) {
        const set = openedStaffByDay.get(d) ?? new Set<string>();
        set.add(sid);
        openedStaffByDay.set(d, set);
      }
      if (r.status !== "closed" || r.closeCash == null) continue;
      const amount = Math.round(num(r.closeCash) * 100) / 100;
      if (!(amount >= 0)) continue;
      closeCashByDay.set(
        d,
        Math.round(((closeCashByDay.get(d) ?? 0) + amount) * 100) / 100,
      );
    }

    const bookRows = await this.database.db
      .select({
        entryDate: pg.cashBookEntries.entryDate,
        direction: pg.cashBookEntries.direction,
        kind: pg.cashBookEntries.kind,
        amount: pg.cashBookEntries.amount,
        description: pg.cashBookEntries.description,
        sourceKey: pg.cashBookEntries.sourceKey,
      })
      .from(pg.cashBookEntries)
      .where(
        and(
          isNull(pg.cashBookEntries.deletedAt),
          gte(pg.cashBookEntries.entryDate, from),
          lte(pg.cashBookEntries.entryDate, lastDay),
        ),
      )
      .orderBy(asc(pg.cashBookEntries.entryDate));

    type DaySys = {
      cashSales: number;
      rentDay: number;
      income: number;
      expense: number;
      rentHeld: number;
    };
    const byDay = new Map<string, DaySys>();
    /** ค่าแรง+คอมแยกวัน+พนักงาน จาก auto:staff */
    const staffWageByDay = new Map<string, Map<string, number>>();
    const touch = (d: string) => {
      const cur = byDay.get(d) ?? {
        cashSales: 0,
        rentDay: 0,
        income: 0,
        expense: 0,
        rentHeld: 0,
      };
      byDay.set(d, cur);
      return cur;
    };

    for (const r of bookRows) {
      const amount = Math.round(num(r.amount) * 100) / 100;
      const key = r.sourceKey ?? "";
      const desc = (r.description ?? "").trim();
      const cur = touch(r.entryDate);
      if (r.direction === "in") {
        cur.income += amount;
        if (r.kind === "sale") {
          if (
            this.isGovSaleDesc(desc, key) ||
            this.isTransferSaleDesc(desc, key)
          ) {
            /* ไม่นับในสูตรเงินทอน */
          } else {
            cur.cashSales += amount;
          }
        }
      } else {
        cur.expense += amount;
        if (this.isRentSourceKey(key)) cur.rentDay += amount;
        const staffWage = /^auto:staff:([^:]+):(.+)$/.exec(key);
        if (staffWage) {
          const wageDay = staffWage[1]!;
          const staffId = staffWage[2]!.trim();
          if (staffId) {
            const m = staffWageByDay.get(wageDay) ?? new Map<string, number>();
            m.set(
              staffId,
              Math.round(((m.get(staffId) ?? 0) + amount) * 100) / 100,
            );
            staffWageByDay.set(wageDay, m);
          }
        }
      }
    }

    const days: CashReconcileMonthReport["days"] = [];
    const end = Number(lastDay.slice(8, 10));
    let runIncome = 0;
    let runExpense = 0;
    let runRent = 0;
    for (let d = 1; d <= end; d++) {
      const day = `${month}-${String(d).padStart(2, "0")}`;
      const cur = byDay.get(day);
      if (cur) {
        runIncome += cur.income;
        runExpense += cur.expense;
        runRent += cur.rentDay;
      }
      const runningNet = Math.round((runIncome - runExpense) * 100) / 100;
      const rentHeld = Math.round(runRent * 100) / 100;
      const systemTarget = Math.round((runningNet + rentHeld) * 100) / 100;
      const openedStaff = openedStaffByDay.get(day) ?? new Set<string>();
      const wageMap = staffWageByDay.get(day) ?? new Map<string, number>();
      let wageTotal = 0;
      for (const sid of openedStaff) {
        wageTotal += wageMap.get(sid) ?? 0;
      }
      wageTotal = Math.round(wageTotal * 100) / 100;
      const saved = savedMap.get(day);
      const keptMap = this.parseBranchAmountMap(saved?.staffCashKeptJson);
      let staffCashKept = Math.round(num(saved?.staffCashKept) * 100) / 100;
      if (keptMap.size) staffCashKept = this.sumBranchAmountMap(keptMap);
      const floatMap = this.parseBranchAmountMap(saved?.floatOutsideJson);
      let floatOutside = Math.round(num(saved?.floatOutside) * 100) / 100;
      if (floatMap.size) floatOutside = this.sumBranchAmountMap(floatMap);
      const rentKept = Math.round(num(saved?.rentKept) * 100) / 100;
      const otherKept = Math.round(num(saved?.otherKept) * 100) / 100;
      const countedCash = Math.round(num(saved?.countedCash) * 100) / 100;
      const countedTransfer =
        Math.round(num(saved?.countedTransfer) * 100) / 100;
      const physicalTotal =
        Math.round(
          (countedCash +
            countedTransfer +
            floatOutside +
            rentKept +
            otherKept) *
            100,
        ) / 100;
      const closeCashCounted =
        Math.round((closeCashByDay.get(day) ?? 0) * 100) / 100;
      const expectedFloat =
        Math.round((closeCashCounted - wageTotal - staffCashKept) * 100) /
        100;
      const hasCount =
        Boolean(saved) &&
        (countedCash > 0 ||
          countedTransfer > 0 ||
          floatOutside > 0 ||
          rentKept > 0 ||
          otherKept > 0);
      days.push({
        day,
        saved: Boolean(saved),
        staffCashKept,
        countedCash,
        countedTransfer,
        floatOutside,
        rentKept,
        otherKept,
        physicalTotal,
        runningNet,
        rentHeld,
        systemTarget,
        expectedFloat,
        floatVariance: null,
        rentVariance: hasCount
          ? Math.round((rentKept - rentHeld) * 100) / 100
          : null,
        variance: hasCount
          ? Math.round((physicalTotal - systemTarget) * 100) / 100
          : null,
      });
    }

    return { month, days: days.reverse() };
  }

  async upsertReconcile(dto: UpsertCashReconcileDto) {
    const day = String(dto.day ?? "").trim();
    if (!isIsoDay(day)) throw new BadRequestException("วันที่ไม่ถูกต้อง");

    const branches = await this.activeBranches();
    const branchIds = new Set(branches.map((b) => b.id));
    const keptMap = this.parseBranchAmountRows(
      dto.staffCashKeptByBranch,
      branchIds,
      "จำนวนเงินเก็บไว้",
    );
    const floatMap = this.parseBranchAmountRows(
      dto.floatOutsideByBranch,
      branchIds,
      "จำนวนทอน/เหรียญ",
    );
    let staffCashKept =
      keptMap.size > 0
        ? this.sumBranchAmountMap(keptMap)
        : Math.round(num(dto.staffCashKept) * 100) / 100;
    let floatOutside =
      floatMap.size > 0
        ? this.sumBranchAmountMap(floatMap)
        : Math.round(num(dto.floatOutside) * 100) / 100;
    const rentKept = Math.round(num(dto.rentKept) * 100) / 100;
    const otherKept = Math.round(num(dto.otherKept) * 100) / 100;
    const countedCash = Math.round(num(dto.countedCash) * 100) / 100;
    const countedTransfer = Math.round(num(dto.countedTransfer) * 100) / 100;
    if (
      staffCashKept < 0 ||
      countedCash < 0 ||
      countedTransfer < 0 ||
      floatOutside < 0 ||
      rentKept < 0 ||
      otherKept < 0 ||
      !Number.isFinite(staffCashKept) ||
      !Number.isFinite(countedCash) ||
      !Number.isFinite(countedTransfer) ||
      !Number.isFinite(floatOutside) ||
      !Number.isFinite(rentKept) ||
      !Number.isFinite(otherKept)
    ) {
      throw new BadRequestException("จำนวนเงินไม่ถูกต้อง");
    }
    const note =
      dto.note === undefined || dto.note === null
        ? null
        : String(dto.note).trim() || null;
    const staffCashKeptJson = this.serializeBranchAmountMap(keptMap);
    const floatOutsideJson = this.serializeBranchAmountMap(floatMap);

    const existing = await this.loadReconcileRow(day);
    if (existing) {
      await this.database.db
        .update(pg.cashReconciles)
        .set({
          staffCashKept: String(staffCashKept),
          staffCashKeptJson,
          countedCash: String(countedCash),
          countedTransfer: String(countedTransfer),
          floatOutside: String(floatOutside),
          floatOutsideJson,
          rentKept: String(rentKept),
          rentKeptJson: null,
          otherKept: String(otherKept),
          note,
          updatedAt: now(),
          deletedAt: null,
        })
        .where(eq(pg.cashReconciles.id, existing.id));
    } else {
      await this.database.db.insert(pg.cashReconciles).values({
        id: `cbr-${randomUUID()}`,
        day,
        staffCashKept: String(staffCashKept),
        staffCashKeptJson,
        countedCash: String(countedCash),
        countedTransfer: String(countedTransfer),
        floatOutside: String(floatOutside),
        floatOutsideJson,
        rentKept: String(rentKept),
        rentKeptJson: null,
        otherKept: String(otherKept),
        note,
        updatedAt: now(),
        deletedAt: null,
      });
    }
    return this.reconcileDay(day);
  }
}
