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
      <!-- ① เก็บไว้ → ทอนวันถัดไป -->
      <section class="ui-card rc-card">
        <div class="rc-card__title">
          <strong>① เก็บไว้จากไลน์</strong>
          <span>{{ dayLabel(report.day) }}</span>
        </div>
        <p class="rc-hint">
          กรอกเฉพาะช่อง<strong>เก็บไว้</strong> — คอลัมน์อื่นมาจากระบบ
        </p>

        <!-- มือถือ: การ์ดแนวตั้ง -->
        <div class="rc-m-list">
          <div
            v-for="b in previewExpectedFloatByBranch"
            :key="`m-kept-${b.branchId}`"
            class="rc-m-card"
          >
            <div class="rc-m-card__head">
              <strong>{{ shortBranch(b.branchName) }}</strong>
              <span class="is-focus">ทอน {{ baht(b.amount) }}</span>
            </div>
            <p class="rc-m-card__meta">
              นับ {{ baht(b.closeCash) }} − ค่าแรง
              <span class="is-out">{{ baht(b.wage) }}</span>
            </p>
            <label class="rc-m-field">
              <span>เก็บไว้</span>
              <input
                class="ui-input rc-sheet__input"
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
          </div>
          <div class="rc-m-total">
            <div>
              <span>รวมเก็บไว้</span>
              <b>{{ baht(previewKeptTotal) }}</b>
            </div>
            <div>
              <span>รวมทอนวันถัดไป</span>
              <b class="is-focus">{{ baht(previewExpectedFloat) }}</b>
            </div>
          </div>
        </div>

        <!-- เดสก์ท็อป: ตาราง -->
        <div class="rc-sheet-wrap rc-desktop">
          <table class="rc-sheet">
            <thead>
              <tr>
                <th class="rc-sheet__item">สาขา</th>
                <th class="num">นับปิดรอบ</th>
                <th class="num">ค่าแรง</th>
                <th class="num rc-sheet__input-col">เก็บไว้</th>
                <th class="num">ทอนวันถัดไป</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="b in previewExpectedFloatByBranch" :key="b.branchId">
                <td class="rc-sheet__item">
                  <strong>{{ shortBranch(b.branchName) }}</strong>
                </td>
                <td class="num is-sys">{{ baht(b.closeCash) }}</td>
                <td class="num is-sys is-out">{{ baht(b.wage) }}</td>
                <td class="num rc-sheet__input-col">
                  <input
                    class="ui-input rc-sheet__input"
                    inputmode="decimal"
                    enterkeyhint="next"
                    placeholder="0"
                    aria-label="เก็บไว้ {{ shortBranch(b.branchName) }}"
                    :value="form.keptByBranch[b.branchId] ?? ''"
                    @input="
                      form.keptByBranch[b.branchId] = sanitizeAmountInput(
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                </td>
                <td class="num is-focus">{{ baht(b.amount) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td class="rc-sheet__item"><strong>รวม</strong></td>
                <td class="num is-sys">{{ baht(previewCashReceived) }}</td>
                <td class="num is-sys is-out">
                  {{ baht(report.system.wageTotal) }}
                </td>
                <td class="num rc-sheet__input-col">
                  <strong>{{ baht(previewKeptTotal) }}</strong>
                </td>
                <td class="num is-focus">
                  <strong>{{ baht(previewExpectedFloat) }}</strong>
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p class="rc-caption">
          ทอนวันถัดไป = นับปิดรอบ − ค่าแรง − เก็บไว้
        </p>
      </section>

      <!-- ② นับเงินในมือ -->
      <section class="ui-card rc-card">
        <div class="rc-card__title">
          <strong>② นับเงินในมือ</strong>
          <span class="rc-badge">กรอก</span>
        </div>
        <p class="rc-hint">กรอกยอดถือไว้จริงทุกช่องด้านล่าง</p>

        <!-- มือถือ: ช่องกรอกเต็มความกว้าง -->
        <div class="rc-m-list">
          <label class="rc-m-field">
            <span>เงินสดในมือ</span>
            <input
              v-model="form.countedCash"
              class="ui-input rc-sheet__input"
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
          <label class="rc-m-field">
            <span>เงินโอนในมือ</span>
            <input
              v-model="form.countedTransfer"
              class="ui-input rc-sheet__input"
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
          <label class="rc-m-field">
            <span
              >ค่าเช่าที่เก็บ
              <i class="rc-m-field__hint"
                >สมุด {{ baht(report.system.rentHeld) }}</i
              ></span
            >
            <input
              v-model="form.rentKept"
              class="ui-input rc-sheet__input"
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
          <label class="rc-m-field">
            <span>อื่นๆ ที่ถือไว้</span>
            <input
              v-model="form.otherKept"
              class="ui-input rc-sheet__input"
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
          <p class="rc-m-group">กองแลกเหรียญ (แยกสาขา)</p>
          <label
            v-for="b in report.input.floatOutsideByBranch"
            :key="`m-float-${b.branchId}`"
            class="rc-m-field"
          >
            <span>{{ shortBranch(b.branchName) }}</span>
            <input
              class="ui-input rc-sheet__input"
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
          <div class="rc-m-total">
            <div>
              <span>นับรวม</span>
              <b class="is-focus">{{ baht(previewPhysical) }}</b>
            </div>
          </div>
        </div>

        <!-- เดสก์ท็อป: ตาราง -->
        <div class="rc-sheet-wrap rc-desktop">
          <table class="rc-sheet rc-sheet--ledger">
            <thead>
              <tr>
                <th class="rc-sheet__item">รายการ</th>
                <th class="num rc-sheet__input-col">จำนวนเงิน</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="rc-sheet__item">เงินสดในมือ</td>
                <td class="num rc-sheet__input-col">
                  <input
                    v-model="form.countedCash"
                    class="ui-input rc-sheet__input"
                    inputmode="decimal"
                    enterkeyhint="next"
                    placeholder="0"
                    @input="
                      form.countedCash = sanitizeAmountInput(
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                </td>
              </tr>
              <tr>
                <td class="rc-sheet__item">เงินโอนในมือ</td>
                <td class="num rc-sheet__input-col">
                  <input
                    v-model="form.countedTransfer"
                    class="ui-input rc-sheet__input"
                    inputmode="decimal"
                    enterkeyhint="next"
                    placeholder="0"
                    @input="
                      form.countedTransfer = sanitizeAmountInput(
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                </td>
              </tr>
              <tr>
                <td class="rc-sheet__item">
                  ค่าเช่าที่เก็บ
                  <span class="rc-sub"
                    >สมุด {{ baht(report.system.rentHeld) }}</span
                  >
                </td>
                <td class="num rc-sheet__input-col">
                  <input
                    v-model="form.rentKept"
                    class="ui-input rc-sheet__input"
                    inputmode="decimal"
                    enterkeyhint="next"
                    placeholder="0"
                    @input="
                      form.rentKept = sanitizeAmountInput(
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                </td>
              </tr>
              <tr>
                <td class="rc-sheet__item">อื่นๆ ที่ถือไว้</td>
                <td class="num rc-sheet__input-col">
                  <input
                    v-model="form.otherKept"
                    class="ui-input rc-sheet__input"
                    inputmode="decimal"
                    enterkeyhint="next"
                    placeholder="0"
                    @input="
                      form.otherKept = sanitizeAmountInput(
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                </td>
              </tr>
              <tr class="rc-sheet__group">
                <td colspan="2">กองแลกเหรียญ (แยกสาขา)</td>
              </tr>
              <tr
                v-for="b in report.input.floatOutsideByBranch"
                :key="`float-${b.branchId}`"
              >
                <td class="rc-sheet__item rc-sheet__item--indent">
                  {{ shortBranch(b.branchName) }}
                </td>
                <td class="num rc-sheet__input-col">
                  <input
                    class="ui-input rc-sheet__input"
                    inputmode="decimal"
                    enterkeyhint="next"
                    placeholder="0"
                    :aria-label="`กองเหรียญ ${shortBranch(b.branchName)}`"
                    :value="form.floatByBranch[b.branchId] ?? ''"
                    @input="
                      form.floatByBranch[b.branchId] = sanitizeAmountInput(
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                </td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td class="rc-sheet__item"><strong>นับรวม</strong></td>
                <td class="num is-focus">
                  <strong>{{ baht(previewPhysical) }}</strong>
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p
          v-if="Math.abs(previewRentVariance) >= 0.005"
          class="rc-caption rc-caption--warn"
        >
          ต่างค่าเช่า
          <b
            :class="{
              'is-ok': previewRentVariance > 0,
              'is-bad': previewRentVariance < 0,
            }"
            >{{ baht(previewRentVariance) }}</b
          >
          (เก็บ {{ baht(previewRentKept) }} − สมุด
          {{ baht(report.system.rentHeld) }})
        </p>
      </section>

      <!-- ③ เทียบระบบ -->
      <section class="ui-card rc-card">
        <div class="rc-card__title">
          <strong>③ เทียบกับระบบ</strong>
          <span class="rc-badge rc-badge--sys">คำนวณอัตโนมัติ</span>
        </div>

        <div class="rc-m-list">
          <div class="rc-m-kv">
            <span>สุทธิสะสมในสมุด</span>
            <b class="is-sys">{{ baht(report.system.runningNet) }}</b>
          </div>
          <div class="rc-m-kv">
            <span>+ ค่าเช่าถือไว้ (สมุด)</span>
            <b class="is-sys">{{ baht(report.system.rentHeld) }}</b>
          </div>
          <div class="rc-m-kv rc-m-kv--sub">
            <span>เป้าในระบบ</span>
            <b>{{ baht(report.system.systemTarget) }}</b>
          </div>
          <div class="rc-m-kv">
            <span>นับรวม (จากข้อ ②)</span>
            <b class="is-focus">{{ baht(previewPhysical) }}</b>
          </div>
          <div class="rc-m-total">
            <div>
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
        </div>

        <div class="rc-sheet-wrap rc-desktop">
          <table class="rc-sheet rc-sheet--ledger">
            <thead>
              <tr>
                <th class="rc-sheet__item">รายการ</th>
                <th class="num">จำนวนเงิน</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="rc-sheet__item">สุทธิสะสมในสมุด</td>
                <td class="num is-sys">{{ baht(report.system.runningNet) }}</td>
              </tr>
              <tr>
                <td class="rc-sheet__item">+ ค่าเช่าถือไว้ (สมุด)</td>
                <td class="num is-sys">{{ baht(report.system.rentHeld) }}</td>
              </tr>
              <tr class="rc-sheet__subtotal">
                <td class="rc-sheet__item"><strong>เป้าในระบบ</strong></td>
                <td class="num">
                  <strong>{{ baht(report.system.systemTarget) }}</strong>
                </td>
              </tr>
              <tr>
                <td class="rc-sheet__item">นับรวม (จากข้อ ②)</td>
                <td class="num is-focus">{{ baht(previewPhysical) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td class="rc-sheet__item"><strong>ส่วนต่าง</strong></td>
                <td
                  class="num"
                  :class="{
                    'is-ok': Math.abs(previewVariance) < 0.005,
                    'is-bad': Math.abs(previewVariance) >= 0.005,
                  }"
                >
                  <strong>{{ baht(previewVariance) }}</strong>
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p class="rc-caption">ส่วนต่าง = นับรวม − เป้าในระบบ (0 = ตรง)</p>

        <label class="rc-note">
          <span>หมายเหตุ</span>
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
  gap: 0.75rem;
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
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem 0.65rem;
  margin-bottom: 0.35rem;
}

.rc-card__title strong {
  color: #0f172a;
  font-size: 1rem;
}

.rc-card__title > span:not(.rc-badge) {
  color: #64748b;
  font-size: 0.75rem;
}

.rc-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.15rem 0.5rem;
  border-radius: 0.35rem;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 0.7rem;
  font-weight: 700;
}

.rc-badge--sys {
  background: #f1f5f9;
  color: #475569;
}

.rc-hint {
  margin: 0 0 0.65rem;
  font-size: 0.8rem;
  color: #64748b;
  line-height: 1.4;
}

.rc-hint strong {
  color: #0f172a;
}

.rc-caption {
  margin: 0.55rem 0 0;
  font-size: 0.75rem;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}

.rc-caption--warn {
  color: #64748b;
}

.rc-caption--warn b {
  font-weight: 800;
}

.rc-sub {
  display: block;
  margin-top: 0.1rem;
  font-size: 0.72rem;
  color: #94a3b8;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

/* —— มือถือ: ฟอร์มแนวตั้ง —— */
.rc-m-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.rc-m-card {
  padding: 0.75rem 0.8rem;
  border: 1px solid #e2e8f0;
  border-radius: 0.55rem;
  background: #fff;
}

.rc-m-card__head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.5rem;
  margin-bottom: 0.25rem;
}

.rc-m-card__head strong {
  font-size: 0.95rem;
  color: #0f172a;
}

.rc-m-card__head span {
  font-size: 0.95rem;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.rc-m-card__meta {
  margin: 0 0 0.55rem;
  font-size: 0.78rem;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.rc-m-field {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  min-width: 0;
}

.rc-m-field > span {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.35rem;
  font-size: 0.88rem;
  font-weight: 700;
  color: #0f172a;
}

.rc-m-field__hint {
  font-style: normal;
  font-size: 0.75rem;
  font-weight: 500;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}

.rc-m-field .rc-sheet__input {
  width: 100%;
  min-height: 2.85rem;
  font-size: 1.2rem;
}

.rc-m-group {
  margin: 0.15rem 0 0;
  padding: 0.4rem 0.55rem;
  border-radius: 0.35rem;
  background: #f1f5f9;
  color: #475569;
  font-size: 0.72rem;
  font-weight: 700;
}

.rc-m-kv {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.75rem;
  padding: 0.45rem 0;
  border-bottom: 1px solid #f1f5f9;
  font-variant-numeric: tabular-nums;
}

.rc-m-kv span {
  font-size: 0.86rem;
  color: #475569;
}

.rc-m-kv b {
  font-size: 0.95rem;
  color: #0f172a;
  white-space: nowrap;
}

.rc-m-kv--sub {
  margin-top: 0.15rem;
  padding-top: 0.55rem;
  border-top: 1px solid #cbd5e1;
  border-bottom: 1px solid #e2e8f0;
}

.rc-m-kv--sub span,
.rc-m-kv--sub b {
  font-weight: 800;
  color: #0f172a;
}

.rc-m-total {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem 1.25rem;
  margin-top: 0.15rem;
  padding: 0.75rem 0.8rem;
  border-radius: 0.55rem;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}

.rc-m-total > div {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
}

.rc-m-total span {
  font-size: 0.72rem;
  font-weight: 700;
  color: #64748b;
}

.rc-m-total b {
  font-size: 1.15rem;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  color: #0f172a;
}

.rc-desktop {
  display: none;
}

/* —— ตารางบัญชี (เดสก์ท็อป) —— */
.rc-sheet-wrap {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  border: 1px solid #e2e8f0;
  border-radius: 0.55rem;
}

.rc-sheet {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
  min-width: 0;
}

.rc-sheet th,
.rc-sheet td {
  padding: 0.55rem 0.65rem;
  border-bottom: 1px solid #e2e8f0;
  font-size: 0.86rem;
  vertical-align: middle;
}

.rc-sheet th {
  background: #f8fafc;
  color: #64748b;
  font-size: 0.72rem;
  font-weight: 700;
  text-align: right;
  white-space: nowrap;
}

.rc-sheet th.rc-sheet__item,
.rc-sheet td.rc-sheet__item {
  text-align: left;
}

.rc-sheet .num {
  text-align: right;
  white-space: nowrap;
}

.rc-sheet tbody tr:last-child td {
  border-bottom: 0;
}

.rc-sheet tfoot td {
  background: #f8fafc;
  border-bottom: 0;
  border-top: 2px solid #cbd5e1;
  font-size: 0.92rem;
}

.rc-sheet__item strong {
  color: #0f172a;
}

.rc-sheet__item--indent {
  padding-left: 1.35rem;
  color: #334155;
}

.rc-sheet__group td {
  background: #f1f5f9;
  color: #475569;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  padding-top: 0.4rem;
  padding-bottom: 0.4rem;
}

.rc-sheet__subtotal td {
  background: #f8fafc;
  border-top: 1px solid #cbd5e1;
}

.rc-sheet__input-col {
  width: 8.5rem;
  background: #eff6ff;
}

.rc-sheet thead .rc-sheet__input-col {
  background: #dbeafe;
  color: #1e40af;
}

.rc-sheet__input {
  width: 100%;
  min-width: 0;
  min-height: 2.4rem;
  padding: 0.35rem 0.5rem;
  font-size: 1.05rem;
  font-weight: 800;
  text-align: right;
  font-variant-numeric: tabular-nums;
  background: #fff;
  border-color: #93c5fd;
}

.rc-note {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  margin-top: 0.75rem;
}

.rc-note span {
  font-size: 0.8rem;
  font-weight: 700;
  color: #0f172a;
}

.rc-note .ui-input {
  width: 100%;
  min-height: 2.5rem;
}

.is-sys {
  color: #475569;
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

.rc-month .is-ok,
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

  .rc-m-list {
    display: none;
  }

  .rc-desktop {
    display: block;
  }

  .rc-head__nav {
    width: auto;
  }

  .rc-sheet {
    min-width: 32rem;
  }

  .rc-sheet--ledger {
    min-width: 0;
  }

  .rc-sheet__input-col {
    width: 10rem;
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
