export type CashBookDirection = "in" | "out";

/** sale = รายได้สาขา · loan = เงินยืม · expense = ค่าใช้จ่าย · other = อื่นๆ */
export type CashBookKind = "sale" | "loan" | "expense" | "other";

export type CashBookEntryRecord = {
  id: string;
  entryDate: string;
  direction: CashBookDirection;
  kind: CashBookKind;
  branchId: string | null;
  branchName?: string | null;
  categoryId: string | null;
  categoryName?: string | null;
  amount: number;
  description: string | null;
  note: string | null;
  /** มีค่า = รายการที่ระบบสร้างอัตโนมัติ */
  sourceKey: string | null;
  auto: boolean;
  updatedAt: string;
};

export type UpsertCashBookEntryDto = {
  entryDate: string;
  direction: CashBookDirection;
  kind: CashBookKind;
  branchId?: string | null;
  categoryId?: string | null;
  amount: number;
  description?: string | null;
  note?: string | null;
};

export type CashBookDaySummary = {
  day: string;
  /** เงินเข้าทั้งหมด (ยอดขาย + ยืม/อื่นๆ) */
  income: number;
  /** เฉพาะยอดขายสาขา */
  sales: number;
  /** เงินเข้าอื่น เช่น ยืมจากเจ้าของ */
  otherIncome: number;
  expense: number;
  net: number;
  count: number;
  /** ยอดขายแยกสาขา — เงินสด / โอน / สวัสดิการ */
  salesByBranch: Array<{
    branchId: string;
    branchName: string;
    cash: number;
    transfer: number;
    government: number;
    /** จำนวนบิลที่มีการโอน (method=transfer) */
    transferBills: number;
    amount: number;
  }>;
};

export type CashBookMonthReport = {
  month: string;
  branches: Array<{ id: string; name: string }>;
  summary: {
    income: number;
    sales: number;
    otherIncome: number;
    expense: number;
    net: number;
    count: number;
  };
  /** สรุปกลุ่มจ่าย + ยอดขายแยกวิธีชำระ ของเดือน */
  buckets: {
    rent: number;
    rentByBranch: Array<{ branchId: string; branchName: string; amount: number }>;
    wage: number;
    goods: number;
    routine: number;
    drawer: number;
    manual: number;
    cashSales: number;
    transferSales: number;
    /** จำนวนบิลที่มีเงินโอนในเดือน */
    transferBills: number;
    /** เงินสวัสดิการ (วิธีชำระ government) */
    governmentSales: number;
    /** เงินเข้าอื่นที่ไม่ใช่ยอดขายและไม่ใช่ยืม */
    otherIn: number;
    /** ยืมเข้าในเดือน */
    loanIn: number;
    /** คืนในเดือน */
    loanOut: number;
    /**
     * รายการ "ยอดยกมา" ในสมุดเดือนนี้ — ยอดลงบัญชีจากเดือนก่อน
     * ไม่ใช่ยอดค้างยืม (ค้างยืมดู loanOpening / loanDue)
     */
    loanBroughtForward: number;
    /** รวมต้นเดือนจากยืม−คืนสะสมก่อนหน้า (= sum loanByPerson.loanOpening) */
    loanOpening: number;
    /** ค้างปลายเดือน = รวม + ยืม − คืน */
    loanDue: number;
    /** ยืม–คืนแยกคน จากข้อความ (ไม่รวมรายการยอดยกมาในสมุด) */
    loanByPerson: Array<{
      person: string;
      /** รวม = ค้างยกมาของคนนี้ จากยืม−คืนก่อนหน้า */
      loanOpening: number;
      loanIn: number;
      loanOut: number;
      /** ค้าง = รวม + ยืม − คืน */
      loanDue: number;
    }>;
    /** รายการยืม/คืนรายวันในเดือนที่ดู — คลิกสรุปแล้วแตกดูได้ */
    loanLines: Array<{
      day: string;
      person: string;
      direction: "in" | "out";
      amount: number;
      description: string;
      /** สำรองไว้ — ตอนนี้ส่งแต่รายการในเดือน (prior=false) */
      prior: boolean;
    }>;
  };
  days: CashBookDaySummary[];
};

/** บันทึกเทียบเงินรายวัน */
export type UpsertCashReconcileDto = {
  day: string;
  /** เงินเก็บไว้แยกสาขา */
  staffCashKeptByBranch?: Array<{ branchId: string; amount: number }>;
  /** รวม — ถ้าไม่ส่งแยกสาขา ใช้ค่านี้ */
  staffCashKept?: number;
  countedCash?: number;
  countedTransfer?: number;
  /** ทอน/เหรียญนอกลิ้นชักแยกสาขา */
  floatOutsideByBranch?: Array<{ branchId: string; amount: number }>;
  /** รวมทอน — ถ้าไม่ส่งแยกสาขา ใช้ค่านี้ */
  floatOutside?: number;
  /** ค่าเช่าที่เก็บในมือ (ไม่แยกสาขา) */
  rentKept?: number;
  /** เงินอื่นๆ ที่ถือไว้ (ไม่แยกสาขา) */
  otherKept?: number;
  note?: string | null;
};

export type CashReconcileDayReport = {
  day: string;
  /** ค่าที่กรอก */
  input: {
    /** รวมทุกสาขา */
    staffCashKept: number;
    staffCashKeptByBranch: Array<{
      branchId: string;
      branchName: string;
      amount: number;
      /** ยอดขายสดสาขานั้นวันนี้ — อ้างอิงตอนกรอก */
      cashSales: number;
    }>;
    countedCash: number;
    countedTransfer: number;
    /** รวมทอน/เหรียญนอกลิ้นชัก */
    floatOutside: number;
    floatOutsideByBranch: Array<{
      branchId: string;
      branchName: string;
      amount: number;
    }>;
    /** ค่าเช่าที่เก็บในมือ (ไม่แยกสาขา) */
    rentKept: number;
    /** เงินอื่นๆ ที่ถือไว้ (ไม่แยกสาขา) */
    otherKept: number;
    note: string | null;
    saved: boolean;
    updatedAt: string | null;
  };
  /** จากสมุด / ปิดรอบ — ระบบคำนวณ */
  system: {
    /** ยอดขายเงินสดในสมุดวันนั้น (อ้างอิง) */
    cashSales: number;
    transferSales: number;
    governmentSales: number;
    /** รับได้รวม (สด+โอน+สวัสดิการ) จากสมุด */
    receivedTotal: number;
    /**
     * เงินสดที่นับได้ตอนปิดรอบ (รวมทุกสาขา)
     * = sum(closeCash) ของกะที่ปิด — ใช้เป็นรับได้ (เงินสด)
     */
    closeCashCounted: number;
    /** แยกสาขา — เงินสดที่นับตอนปิดรอบ */
    closeCashCountedByBranch: Array<{
      branchId: string;
      branchName: string;
      amount: number;
    }>;
    /** ค่าแรง+คอมเฉพาะพนักงานที่เปิดรอบวันนั้น */
    wageTotal: number;
    /** ค่าแรง+คอมแยกสาขา (ตามรอบที่เปิด) */
    wageByBranch: Array<{
      branchId: string;
      branchName: string;
      amount: number;
    }>;
    /** ค่าเช่าที่หักในสมุดวันนั้น */
    rentDay: number;
    /** ค่าเช่าสะสมต้นเดือน → วันนี้ (ถือไว้ในมือ) */
    rentHeld: number;
    /** สุทธิสะสมต้นเดือน → วันนี้ */
    runningNet: number;
    /** เป้าเทียบ = สุทธิสะสม + ค่าเช่าถือไว้ */
    systemTarget: number;
  };
  /** สูตรข้อ 1: นับปิดรอบ − ค่าแรงคอม − เงินเก็บไว้ */
  expectedFloat: number;
  /** เงินทอนวันถัดไปแยกสาขา */
  expectedFloatByBranch: Array<{
    branchId: string;
    branchName: string;
    closeCash: number;
    wage: number;
    kept: number;
    amount: number;
  }>;
  /** เลิกใช้ — กองแลกเหรียญนอกไม่เทียบกับทอนวันถัดไป */
  floatVariance: number;
  /** ค่าเช่าที่เก็บ − ค่าเช่าในสมุดสะสม */
  rentVariance: number;
  /** นับจริงรวม (สด+โอน+ทอน+ค่าเช่า+อื่นๆ) */
  physicalTotal: number;
  /** นับจริง − เป้าในระบบ */
  variance: number;
};

export type CashReconcileMonthReport = {
  month: string;
  days: Array<{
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
  }>;
};
