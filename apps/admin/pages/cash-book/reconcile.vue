<script setup lang="ts">
type KeptBranch = {
  branchId: string;
  branchName: string;
  amount: number;
  cashSales: number;
};

type FloatBranch = {
  branchId: string;
  branchName: string;
  amount: number;
};

type ReconcileDay = {
  day: string;
  input: {
    staffCashKept: number;
    staffCashKeptByBranch: KeptBranch[];
    countedCash: number;
    countedTransfer: number;
    floatOutside: number;
    floatOutsideByBranch: FloatBranch[];
    rentKept: number;
    otherKept: number;
    note: string | null;
    saved: boolean;
    updatedAt: string | null;
  };
  system: {
    cashSales: number;
    transferSales: number;
    governmentSales: number;
    receivedTotal: number;
    closeCashCounted: number;
    closeCashCountedByBranch: Array<{
      branchId: string;
      branchName: string;
      amount: number;
    }>;
    wageTotal: number;
    wageByBranch: Array<{
      branchId: string;
      branchName: string;
      amount: number;
    }>;
    rentDay: number;
    rentHeld: number;
    runningNet: number;
    systemTarget: number;
  };
  expectedFloat: number;
  expectedFloatByBranch: Array<{
    branchId: string;
    branchName: string;
    closeCash: number;
    wage: number;
    kept: number;
    amount: number;
  }>;
  floatVariance: number;
  rentVariance: number;
  physicalTotal: number;
  variance: number;
};

type MonthRow = {
  day: string;
  saved: boolean;
  staffCashKept: number;
  countedCash: number;
  countedTransfer: number;
  floatOutside: number;
  rentKept: number;
  otherKept: number;
  physicalTotal: number;
  runningNet: number;
  rentHeld: number;
  systemTarget: number;
  expectedFloat: number;
  floatVariance: number | null;
  rentVariance: number | null;
  variance: number | null;
};

type MonthReport = { month: string; days: MonthRow[] };

const { get, post } = useAdminApi();

function bangkokToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const day = ref(bangkokToday());
const report = ref<ReconcileDay | null>(null);
const monthReport = ref<MonthReport | null>(null);
const pending = ref(false);
const saving = ref(false);
const error = ref("");
const message = ref("");
let messageTimer: ReturnType<typeof setTimeout> | null = null;

const form = reactive({
  keptByBranch: {} as Record<string, string>,
  floatByBranch: {} as Record<string, string>,
  rentKept: "",
  otherKept: "",
  countedCash: "",
  countedTransfer: "",
  note: "",
});

function baht(n: number) {
  return n.toLocaleString("th-TH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function parseAmount(raw: string) {
  const n = Number(String(raw).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

function sanitizeAmountInput(raw: string) {
  let t = String(raw ?? "").replace(/[^\d.,]/g, "").replace(/,/g, ".");
  const dot = t.indexOf(".");
  if (dot >= 0) {
    t = t.slice(0, dot + 1) + t.slice(dot + 1).replace(/\./g, "");
  }
  return t;
}

function flash(msg: string) {
  message.value = msg;
  if (messageTimer) clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    message.value = "";
  }, 2800);
}

function dayLabel(iso: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
}

function fillForm(r: ReconcileDay) {
  const kept: Record<string, string> = {};
  for (const b of r.input.staffCashKeptByBranch ?? []) {
    kept[b.branchId] =
      r.input.saved && b.amount > 0 ? String(b.amount) : "";
  }
  form.keptByBranch = kept;
  const floats: Record<string, string> = {};
  for (const b of r.input.floatOutsideByBranch ?? []) {
    floats[b.branchId] =
      r.input.saved && b.amount > 0 ? String(b.amount) : "";
  }
  form.floatByBranch = floats;
  form.rentKept =
    r.input.saved && r.input.rentKept > 0 ? String(r.input.rentKept) : "";
  form.otherKept =
    r.input.saved && r.input.otherKept > 0 ? String(r.input.otherKept) : "";
  form.countedCash = r.input.saved ? String(r.input.countedCash) : "";
  form.countedTransfer = r.input.saved ? String(r.input.countedTransfer) : "";
  form.note = r.input.note ?? "";
}

function shortBranch(name: string) {
  if (/หลุมดิน/.test(name)) return "หลุมดิน";
  if (/เจ็ดเสมียน/.test(name)) return "เจ็ดเสมียน";
  if (/บ้านฆ้อง|ฆ้อง/.test(name)) return "บ้านฆ้อง";
  return name;
}

const previewKeptTotal = computed(() => {
  const rows = report.value?.input.staffCashKeptByBranch ?? [];
  let sum = 0;
  for (const b of rows) {
    sum += parseAmount(form.keptByBranch[b.branchId] ?? "");
  }
  return Math.round(sum * 100) / 100;
});

/** รับได้เงินสด = นับปิดรอบ (closeCash) ไม่ใช่เงินในมือบนหน้านี้ */
const previewCashReceived = computed(
  () => report.value?.system.closeCashCounted ?? 0,
);

const previewExpectedFloatByBranch = computed(() => {
  const rows = report.value?.expectedFloatByBranch ?? [];
  return rows.map((b) => {
    const kept = parseAmount(form.keptByBranch[b.branchId] ?? "");
    const amount = Math.round((b.closeCash - b.wage - kept) * 100) / 100;
    return { ...b, kept, amount };
  });
});

const previewExpectedFloat = computed(() => {
  return (
    Math.round(
      previewExpectedFloatByBranch.value.reduce((s, b) => s + b.amount, 0) *
        100,
    ) / 100
  );
});

const previewFloatOutside = computed(() => {
  const rows = report.value?.input.floatOutsideByBranch ?? [];
  let sum = 0;
  for (const b of rows) {
    sum += parseAmount(form.floatByBranch[b.branchId] ?? "");
  }
  return Math.round(sum * 100) / 100;
});

const previewRentKept = computed(() => parseAmount(form.rentKept));
const previewOtherKept = computed(() => parseAmount(form.otherKept));

const previewRentVariance = computed(() => {
  if (!report.value) return 0;
  return (
    Math.round(
      (previewRentKept.value - report.value.system.rentHeld) * 100,
    ) / 100
  );
});

const previewPhysical = computed(() => {
  return (
    Math.round(
      (parseAmount(form.countedCash) +
        parseAmount(form.countedTransfer) +
        previewFloatOutside.value +
        previewRentKept.value +
        previewOtherKept.value) *
        100,
    ) / 100
  );
});

const previewVariance = computed(() => {
  if (!report.value) return 0;
  return (
    Math.round(
      (previewPhysical.value - report.value.system.systemTarget) * 100,
    ) / 100
  );
});

async function loadDay() {
  pending.value = true;
  error.value = "";
  try {
    const r = await get<ReconcileDay>(
      `/cash-book/reconcile?day=${encodeURIComponent(day.value)}`,
    );
    report.value = r;
    fillForm(r);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "โหลดไม่สำเร็จ";
    report.value = null;
    monthReport.value = null;
    pending.value = false;
    return;
  }

  try {
    const month = day.value.slice(0, 7);
    monthReport.value = await get<MonthReport>(
      `/cash-book/reconcile/month?month=${encodeURIComponent(month)}`,
    );
  } catch {
    monthReport.value = null;
  } finally {
    pending.value = false;
  }
}

async function shiftDay(delta: number) {
  const d = new Date(`${day.value}T12:00:00`);
  d.setDate(d.getDate() + delta);
  day.value = d.toISOString().slice(0, 10);
  await loadDay();
}

async function goToday() {
  day.value = bangkokToday();
  await loadDay();
}

async function save() {
  if (!report.value) return;
  saving.value = true;
  error.value = "";
  try {
    const staffCashKeptByBranch = (
      report.value.input.staffCashKeptByBranch ?? []
    ).map((b) => ({
      branchId: b.branchId,
      amount: parseAmount(form.keptByBranch[b.branchId] ?? ""),
    }));
    const floatOutsideByBranch = (
      report.value.input.floatOutsideByBranch ?? []
    ).map((b) => ({
      branchId: b.branchId,
      amount: parseAmount(form.floatByBranch[b.branchId] ?? ""),
    }));
    const r = await post<ReconcileDay>("/cash-book/reconcile", {
      day: day.value,
      staffCashKeptByBranch,
      staffCashKept: previewKeptTotal.value,
      countedCash: parseAmount(form.countedCash),
      countedTransfer: parseAmount(form.countedTransfer),
      floatOutsideByBranch,
      floatOutside: previewFloatOutside.value,
      rentKept: parseAmount(form.rentKept),
      otherKept: parseAmount(form.otherKept),
      note: form.note.trim() || null,
    });
    report.value = r;
    fillForm(r);
    flash("บันทึกเทียบเงินแล้ว");
    const month = day.value.slice(0, 7);
    monthReport.value = await get<MonthReport>(
      `/cash-book/reconcile/month?month=${encodeURIComponent(month)}`,
    );
  } catch (e) {
    error.value = e instanceof Error ? e.message : "บันทึกไม่สำเร็จ";
  } finally {
    saving.value = false;
  }
}

function pickMonthDay(d: string) {
  day.value = d;
  void loadDay();
}

onMounted(() => {
  void loadDay();
});
</script>

<template>
  <div class="rc-page">
    <header class="rc-head">
      <div class="rc-head__title">
        <h1>เทียบเงิน</h1>
        <NuxtLink to="/cash-book" class="rc-link">สมุดรายวัน</NuxtLink>
      </div>
      <div class="rc-head__nav">
        <button type="button" class="ui-btn rc-nav-btn" @click="shiftDay(-1)">
          ←
        </button>
        <input
          v-model="day"
          class="ui-input rc-day"
          type="date"
          @change="loadDay"
        />
        <button type="button" class="ui-btn rc-nav-btn" @click="shiftDay(1)">
          →
        </button>
        <button type="button" class="ui-btn" @click="goToday">วันนี้</button>
      </div>
    </header>

    <p v-if="error" class="rc-error">{{ error }}</p>
    <p v-if="message" class="rc-ok">{{ message }}</p>
    <p v-if="pending && !report" class="rc-muted">กำลังโหลด…</p>

    <template v-if="report">
      <section class="ui-card rc-card">
        <div class="rc-card__title">
          <strong>① เก็บไว้จากไลน์</strong>
          <span>{{ dayLabel(report.day) }}</span>
        </div>

        <div class="rc-formula">
          <div class="rc-formula__part">
            <span>นับปิดรอบ</span>
            <b class="is-in">{{ baht(previewCashReceived) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">−</i>
          <div class="rc-formula__part">
            <span>ค่าแรง</span>
            <b class="is-out">{{ baht(report.system.wageTotal) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">−</i>
          <div class="rc-formula__part">
            <span>เก็บไว้</span>
            <b>{{ baht(previewKeptTotal) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">=</i>
          <div class="rc-formula__part rc-formula__part--result">
            <span>ทอนวันถัดไป</span>
            <b class="is-focus">{{ baht(previewExpectedFloat) }}</b>
          </div>
        </div>

        <p class="rc-hint">กรอกเงินเก็บไว้แต่ละสาขา (จากไลน์) → เห็นทอนวันถัดไป</p>
        <div class="rc-branch-ton">
          <div
            v-for="b in previewExpectedFloatByBranch"
            :key="b.branchId"
            class="rc-branch-ton__item"
          >
            <div class="rc-branch-ton__head">
              <strong>{{ shortBranch(b.branchName) }}</strong>
              <b class="is-focus">ทอน {{ baht(b.amount) }}</b>
            </div>
            <label class="rc-row">
              <div class="rc-row__label"><strong>เก็บไว้</strong></div>
              <input
                class="ui-input"
                inputmode="decimal"
                enterkeyhint="next"
                placeholder="0"
                :value="form.keptByBranch[b.branchId] ?? ''"
                @input="
                  form.keptByBranch[b.branchId] = sanitizeAmountInput(
                    ($event.target as HTMLInputElement).value,
                  )
                "
              />
            </label>
            <p class="rc-branch-ton__meta">
              นับ {{ baht(b.closeCash) }} − ค่าแรง {{ baht(b.wage) }} − เก็บ
              {{ baht(b.kept) }}
            </p>
          </div>
        </div>
      </section>

      <section class="ui-card rc-card">
        <div class="rc-card__title">
          <strong>② เงินในมือ</strong>
        </div>

        <p class="rc-hint">กรอกยอดถือไว้จริง</p>
        <div class="rc-rows rc-rows--2">
          <label class="rc-row">
            <div class="rc-row__label"><strong>เงินสดในมือ</strong></div>
            <input
              v-model="form.countedCash"
              class="ui-input"
              inputmode="decimal"
              enterkeyhint="next"
              placeholder="0"
              @input="
                form.countedCash = sanitizeAmountInput(
                  ($event.target as HTMLInputElement).value,
                )
              "
            />
          </label>
          <label class="rc-row">
            <div class="rc-row__label"><strong>เงินโอนในมือ</strong></div>
            <input
              v-model="form.countedTransfer"
              class="ui-input"
              inputmode="decimal"
              enterkeyhint="next"
              placeholder="0"
              @input="
                form.countedTransfer = sanitizeAmountInput(
                  ($event.target as HTMLInputElement).value,
                )
              "
            />
          </label>
          <label class="rc-row">
            <div class="rc-row__label">
              <strong>ค่าเช่าที่เก็บ</strong>
              <span>สมุด {{ baht(report.system.rentHeld) }}</span>
            </div>
            <input
              v-model="form.rentKept"
              class="ui-input"
              inputmode="decimal"
              enterkeyhint="next"
              placeholder="0"
              @input="
                form.rentKept = sanitizeAmountInput(
                  ($event.target as HTMLInputElement).value,
                )
              "
            />
          </label>
          <label class="rc-row">
            <div class="rc-row__label"><strong>อื่นๆ</strong></div>
            <input
              v-model="form.otherKept"
              class="ui-input"
              inputmode="decimal"
              enterkeyhint="next"
              placeholder="0"
              @input="
                form.otherKept = sanitizeAmountInput(
                  ($event.target as HTMLInputElement).value,
                )
              "
            />
          </label>
        </div>

        <p class="rc-hint rc-hint--gap">
          กองแลกเหรียญ (ให้สาขาแลกไปทอน)
        </p>
        <div class="rc-rows">
          <label
            v-for="b in report.input.floatOutsideByBranch"
            :key="`float-${b.branchId}`"
            class="rc-row"
          >
            <div class="rc-row__label">
              <strong>{{ shortBranch(b.branchName) }}</strong>
            </div>
            <input
              class="ui-input"
              inputmode="decimal"
              enterkeyhint="next"
              placeholder="0"
              :value="form.floatByBranch[b.branchId] ?? ''"
              @input="
                form.floatByBranch[b.branchId] = sanitizeAmountInput(
                  ($event.target as HTMLInputElement).value,
                )
              "
            />
          </label>
        </div>

        <div class="rc-formula rc-formula--stack">
          <div class="rc-formula__part">
            <span>สด</span>
            <b>{{ baht(parseAmount(form.countedCash)) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">+</i>
          <div class="rc-formula__part">
            <span>โอน</span>
            <b>{{ baht(parseAmount(form.countedTransfer)) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">+</i>
          <div class="rc-formula__part">
            <span>กองเหรียญ</span>
            <b>{{ baht(previewFloatOutside) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">+</i>
          <div class="rc-formula__part">
            <span>เช่า</span>
            <b>{{ baht(previewRentKept) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">+</i>
          <div class="rc-formula__part">
            <span>อื่นๆ</span>
            <b>{{ baht(previewOtherKept) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">=</i>
          <div class="rc-formula__part rc-formula__part--result">
            <span>นับรวม</span>
            <b class="is-focus">{{ baht(previewPhysical) }}</b>
          </div>
        </div>
        <p
          v-if="Math.abs(previewRentVariance) >= 0.005"
          class="rc-hint rc-hint--warn"
        >
          ต่างเช่า
          <b
            :class="{
              'is-ok': previewRentVariance > 0,
              'is-bad': previewRentVariance < 0,
            }"
            >{{ baht(previewRentVariance) }}</b
          >
          (เก็บ {{ baht(previewRentKept) }} · สมุด
          {{ baht(report.system.rentHeld) }})
        </p>
      </section>

      <section class="ui-card rc-card">
        <div class="rc-card__title">
          <strong>③ เทียบระบบ</strong>
        </div>

        <div class="rc-formula">
          <div class="rc-formula__part">
            <span>สุทธิสะสม</span>
            <b>{{ baht(report.system.runningNet) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">+</i>
          <div class="rc-formula__part">
            <span>ค่าเช่าถือไว้</span>
            <b>{{ baht(report.system.rentHeld) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">=</i>
          <div class="rc-formula__part">
            <span>เป้าในระบบ</span>
            <b>{{ baht(report.system.systemTarget) }}</b>
          </div>
        </div>

        <div class="rc-formula">
          <div class="rc-formula__part">
            <span>นับรวม</span>
            <b>{{ baht(previewPhysical) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">−</i>
          <div class="rc-formula__part">
            <span>เป้า</span>
            <b>{{ baht(report.system.systemTarget) }}</b>
          </div>
          <i class="rc-formula__op" aria-hidden="true">=</i>
          <div class="rc-formula__part rc-formula__part--result">
            <span>ส่วนต่าง</span>
            <b
              :class="{
                'is-ok': Math.abs(previewVariance) < 0.005,
                'is-bad': Math.abs(previewVariance) >= 0.005,
              }"
              >{{ baht(previewVariance) }}</b
            >
          </div>
        </div>

        <label class="rc-row rc-row--note">
          <div class="rc-row__label"><strong>หมายเหตุ</strong></div>
          <input
            v-model="form.note"
            class="ui-input"
            placeholder="จากไลน์… / เงินขาดเพราะ…"
          />
        </label>
      </section>
    </template>

    <section v-if="monthReport" class="ui-card rc-card">
      <div class="rc-card__title">
        <strong>สรุปเดือน {{ monthReport.month }}</strong>
        <span>แตะวันเพื่อเปิด</span>
      </div>
      <div class="rc-month-wrap">
        <table class="rc-month">
          <thead>
            <tr>
              <th>วัน</th>
              <th class="num hide-sm">เก็บไว้</th>
              <th class="num">นับจริง</th>
              <th class="num">เป้า</th>
              <th class="num hide-sm">ทอน</th>
              <th class="num">ต่าง</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in monthReport.days"
              :key="row.day"
              :class="{
                'is-active': row.day === day,
                'is-saved': row.saved,
              }"
              @click="pickMonthDay(row.day)"
            >
              <td>{{ dayLabel(row.day) }}</td>
              <td class="num hide-sm">
                {{ row.saved ? baht(row.staffCashKept) : "—" }}
              </td>
              <td class="num">
                {{ row.saved ? baht(row.physicalTotal) : "—" }}
              </td>
              <td class="num">{{ baht(row.systemTarget) }}</td>
              <td class="num hide-sm">{{ baht(row.expectedFloat) }}</td>
              <td
                class="num"
                :class="{
                  'is-ok':
                    row.variance != null && Math.abs(row.variance) < 0.005,
                  'is-bad':
                    row.variance != null && Math.abs(row.variance) >= 0.005,
                }"
              >
                {{ row.variance == null ? "—" : baht(row.variance) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- แถบบันทึกติดล่าง (มือถือ) -->
    <div v-if="report" class="rc-sticky">
      <div class="rc-sticky__meta">
        <strong
          :class="{
            'is-ok': Math.abs(previewVariance) < 0.005,
            'is-bad': Math.abs(previewVariance) >= 0.005,
          }"
          >ต่าง {{ baht(previewVariance) }}</strong
        >
        <span v-if="report.input.saved" class="rc-muted">
          บันทึกแล้ว
          {{
            report.input.updatedAt
              ? new Date(report.input.updatedAt).toLocaleString("th-TH", {
                  day: "numeric",
                  month: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : ""
          }}
        </span>
      </div>
      <button
        type="button"
        class="ui-btn ui-btn--primary rc-sticky__btn"
        :disabled="saving || pending"
        @click="save"
      >
        {{ saving ? "กำลังบันทึก…" : "บันทึก" }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.rc-page {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding-bottom: 5.5rem;
}

.rc-head {
  display: flex;
  flex-wrap: wrap;
  gap: 0.55rem 0.85rem;
  align-items: center;
  justify-content: space-between;
}

.rc-head__title {
  display: flex;
  align-items: baseline;
  gap: 0.65rem;
}

.rc-head h1 {
  margin: 0;
  font-size: 1.25rem;
}

.rc-link {
  font-size: 0.82rem;
  color: #2563eb;
  text-decoration: none;
}

.rc-head__nav {
  display: flex;
  flex-wrap: nowrap;
  gap: 0.35rem;
  align-items: center;
  width: 100%;
}

.rc-day {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 11rem;
}

.rc-nav-btn {
  min-width: 2.5rem;
  padding-inline: 0.55rem;
}

.rc-error,
.rc-ok {
  margin: 0;
  font-weight: 700;
}

.rc-error {
  color: #b91c1c;
}

.rc-ok {
  color: #047857;
}

.rc-muted {
  color: #94a3b8;
  font-size: 0.78rem;
}

.rc-card {
  padding: 0.85rem 1rem 1rem;
}

.rc-card__title {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.25rem 0.65rem;
  margin-bottom: 0.55rem;
}

.rc-card__title strong {
  color: #0f172a;
  font-size: 0.98rem;
}

.rc-card__title span {
  color: #64748b;
  font-size: 0.75rem;
}

.rc-formula {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.35rem 0.45rem;
  margin: 0 0 0.85rem;
  padding: 0.7rem 0.75rem;
  border-radius: 0.75rem;
  background: #f8fafc;
}

.rc-formula__part {
  flex: 1 1 4.5rem;
  min-width: 4.2rem;
}

.rc-formula__part span {
  display: block;
  font-size: 0.78rem;
  font-weight: 700;
  color: #64748b;
  margin-bottom: 0.15rem;
}

.rc-formula__part b {
  display: block;
  font-size: 1.1rem;
  font-weight: 800;
  color: #0f172a;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
}

.rc-formula__part--result {
  flex: 1 1 100%;
  margin-top: 0.25rem;
  padding-top: 0.45rem;
  border-top: 1px solid #e2e8f0;
}

.rc-formula__part--result b {
  font-size: 1.35rem;
}

.rc-formula__op {
  flex: 0 0 auto;
  font-style: normal;
  font-size: 1.1rem;
  font-weight: 800;
  color: #94a3b8;
  padding-bottom: 0.1rem;
  line-height: 1;
}

.rc-hint {
  margin: 0 0 0.45rem;
  font-size: 0.8rem;
  color: #64748b;
}

.rc-hint--gap {
  margin-top: 0.9rem;
}

.rc-hint--warn {
  margin-top: 0.55rem;
  font-variant-numeric: tabular-nums;
}

.rc-hint--warn b {
  font-weight: 800;
}

.rc-branch-ton {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.rc-branch-ton__item {
  padding-bottom: 0.65rem;
  border-bottom: 1px solid #f1f5f9;
}

.rc-branch-ton__item:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}

.rc-branch-ton__head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.5rem;
  margin-bottom: 0.35rem;
}

.rc-branch-ton__head strong {
  font-size: 0.95rem;
  color: #0f172a;
}

.rc-branch-ton__head b {
  font-size: 1.05rem;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.rc-branch-ton__meta {
  margin: 0.35rem 0 0;
  font-size: 0.78rem;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.rc-formula--stack {
  margin-top: 0.85rem;
}

.rc-rows {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.rc-rows--2 {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.rc-row {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  min-width: 0;
}

.rc-row--note {
  margin-top: 0.55rem;
}

.rc-row__label {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.5rem;
  min-width: 0;
}

.rc-row__label strong {
  font-size: 0.92rem;
  color: #0f172a;
}

.rc-row__label span {
  font-size: 0.78rem;
  color: #64748b;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.rc-row .ui-input {
  width: 100%;
  font-size: 1.25rem;
  font-weight: 800;
  min-height: 3rem;
  font-variant-numeric: tabular-nums;
}

.is-in {
  color: #047857 !important;
}

.is-out {
  color: #c2410c !important;
}

.is-focus {
  color: #1d4ed8 !important;
}

.is-ok {
  color: #047857 !important;
}

.is-bad {
  color: #c2410c !important;
}

.rc-sticky {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.65rem 0.85rem calc(0.65rem + env(safe-area-inset-bottom));
  background: rgba(255, 255, 255, 0.96);
  border-top: 1px solid #e2e8f0;
  backdrop-filter: blur(8px);
}

.rc-sticky__meta {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
}

.rc-sticky__meta strong {
  font-size: 1rem;
  font-variant-numeric: tabular-nums;
}

.rc-sticky__btn {
  flex: 0 0 auto;
  min-width: 7.5rem;
  min-height: 2.75rem;
  font-size: 1rem;
  font-weight: 800;
}

.rc-month-wrap {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.rc-month {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
}

.rc-month th,
.rc-month td {
  padding: 0.55rem 0.4rem;
  border-bottom: 1px solid #e2e8f0;
  font-size: 0.82rem;
}

.rc-month th {
  text-align: right;
  color: #64748b;
  font-size: 0.7rem;
}

.rc-month th:first-child,
.rc-month td:first-child {
  text-align: left;
}

.rc-month .num {
  text-align: right;
  white-space: nowrap;
}

.rc-month tbody tr {
  cursor: pointer;
}

.rc-month tbody tr:active td,
.rc-month tbody tr:hover td {
  background: #f8fafc;
}

.rc-month tbody tr.is-active td {
  background: #eff6ff;
}

.rc-month .is-ok {
  font-weight: 700;
}

.rc-month .is-bad {
  font-weight: 700;
}

.hide-sm {
  display: none;
}

@media (max-width: 560px) {
  .rc-page {
    gap: 0.55rem;
  }

  .rc-card {
    padding: 0.75rem 0.8rem 0.9rem;
  }

  .rc-head__nav {
    display: grid;
    grid-template-columns: 2.5rem 1fr 2.5rem auto;
    width: 100%;
  }

  .rc-day {
    max-width: none;
    width: 100%;
  }

  .rc-sticky {
    /* เผื่อ safe area + กันทับเนื้อหา */
    padding-left: max(0.85rem, env(safe-area-inset-left));
    padding-right: max(0.85rem, env(safe-area-inset-right));
  }

  .rc-sticky__btn {
    flex: 1 1 auto;
    min-width: 0;
  }
}

@media (min-width: 720px) {
  .hide-sm {
    display: table-cell;
  }

  .rc-head__nav {
    width: auto;
  }

  .rc-formula__part--result {
    flex: 1 1 7rem;
    margin-top: 0;
    padding-top: 0;
    border-top: 0;
    padding-left: 0.55rem;
    border-left: 1px solid #e2e8f0;
  }

  .rc-formula__part--result b {
    font-size: 1.25rem;
  }

  .rc-formula--stack .rc-formula__part--result {
    flex: 1 1 100%;
    margin-top: 0.25rem;
    padding-top: 0.45rem;
    padding-left: 0;
    border-left: 0;
    border-top: 1px solid #e2e8f0;
  }

  .rc-branch-ton {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.75rem 1rem;
  }

  .rc-branch-ton__item {
    padding-bottom: 0;
    border-bottom: 0;
  }

  .rc-rows,
  .rc-rows--2 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.75rem 1rem;
  }

  .rc-rows--2 {
    grid-template-columns: 1fr 1fr;
  }

  .rc-sticky {
    left: auto;
    right: 1.25rem;
    bottom: 1rem;
    width: min(22rem, calc(100vw - 2rem));
    border: 1px solid #e2e8f0;
    border-radius: 0.9rem;
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
    padding-bottom: 0.65rem;
  }

  .rc-sticky__btn {
    flex: 0 0 auto;
  }
}
</style>
