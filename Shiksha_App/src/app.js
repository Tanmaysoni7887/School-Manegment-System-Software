// ============================================================
// SCHOOL MANAGEMENT SYSTEM - ENTERPRISE CORE LOGIC (v2.0)
// Fully Offline, Multi-School Configurable, Safe Migration
// ============================================================

const CLASSES = ['NC', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
const MONTHS_LIST = ['April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December', 'January', 'February', 'March'];
const SYS_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const isEl = !!window.electronAPI;
let svT = null;
let curFSid = null;
let curPayFeeIndex = null;
let selClassForSections = 'NC';
let curSummaryMonthKey = null; // Independent state for Month-wise Collection Summary filter e.g. "October_2026"
let pendingPaymentData = null; // For payment confirmation summary modal before final commit
let curVoidReceiptNo = null;   // Active receipt number selected for void reversal
let activeReceiptNo = null;    // Current receipt number for printing (A4 / Thermal)
let curDailyFilter = 'today';  // Active shortcut for Daily Collection Report

// ============================================================
// PERFORMANCE OPTIMIZATION INDICES & CACHES (v2.0)
// High-speed O(1) in-memory maps for 2000+ student records
// ============================================================
let _idxStudentById = new Map();
let _idxPaymentsByStudent = new Map();
let _idxFeesByStudent = new Map();
let _idxTransportPaymentsByStudent = new Map();
let _idxTransportAssignByStudent = new Map();
let _activeStudentsCache = null;
let _activeTransportStudentsCache = null;
let _indicesDirty = true;
let _dashboardMetricsCache = null;
let _top10DefaultersCache = null;
let _cachedValidTransactions = null;
let _idxStudentCurrentSessionDue = new Map();
let _idxStudentPreviousArrears = new Map();
let _idxStudentArrearsBreakdown = new Map();
let _idxPendingFeesDueList = new Map();
let _monthlyRevenueCache = null;

let _cachedFilteredTransactions = null;
let _colCurrentPage = 1;
let _colPageSize = 50;

function ensurePerformanceIndices() {
  if (!_indicesDirty && _idxStudentById.size > 0) return;
  _idxStudentById.clear();
  _idxPaymentsByStudent.clear();
  _idxFeesByStudent.clear();
  _idxTransportPaymentsByStudent.clear();
  _idxTransportAssignByStudent.clear();
  _activeStudentsCache = null;
  _activeTransportStudentsCache = null;

  (DB.students || []).forEach(s => {
    _idxStudentById.set(s.id, s);
    s._searchStr = `${s.name || ''} ${s.admno || ''} ${s.srNo || ''} ${s.father || ''} ${s.mother || ''} ${s.phone || ''}`.toLowerCase();
  });

  (DB.payments || []).forEach(p => {
    if (p.reversed) return;
    const sid = p.studentId;
    let list = _idxPaymentsByStudent.get(sid);
    if (!list) {
      list = [];
      _idxPaymentsByStudent.set(sid, list);
    }
    list.push(p);
  });

  if (DB.fees && typeof DB.fees === 'object') {
    Object.entries(DB.fees).forEach(([k, arr]) => {
      if (!Array.isArray(arr) || arr.length === 0) return;
      const underIdx = k.indexOf('_');
      if (underIdx === -1) return;
      const sid = parseInt(k.substring(0, underIdx));
      if (isNaN(sid)) return;
      let list = _idxFeesByStudent.get(sid);
      if (!list) {
        list = [];
        _idxFeesByStudent.set(sid, list);
      }
      list.push({ key: k, arr });
    });
  }

  // Transport indexing for high-speed calculation
  if (DB.transport && typeof DB.transport === 'object') {
    if (Array.isArray(DB.transport.payments)) {
      DB.transport.payments.forEach(p => {
        if (p.reversed) return;
        const sid = p.studentId;
        let list = _idxTransportPaymentsByStudent.get(sid);
        if (!list) {
          list = [];
          _idxTransportPaymentsByStudent.set(sid, list);
        }
        list.push(p);
      });
    }
    if (DB.transport.assignments && typeof DB.transport.assignments === 'object') {
      Object.entries(DB.transport.assignments).forEach(([sidStr, assign]) => {
        _idxTransportAssignByStudent.set(Number(sidStr), assign);
      });
    }
  }

  _indicesDirty = false;
}

function invalidatePerformanceIndices() {
  _indicesDirty = true;
  _idxStudentCurrentSessionDue.clear();
  _idxStudentPreviousArrears.clear();
  _idxStudentArrearsBreakdown.clear();
  _idxPendingFeesDueList.clear();
  _monthlyRevenueCache = null;
  _dashboardMetricsCache = null;
  _top10DefaultersCache = null;
  _finPageMetricsCache = null;
  _activeStudentsCache = null;
  _activeTransportStudentsCache = null;
  _cachedValidTransactions = null;
  _cachedFilteredTransactions = null;
  if (typeof window !== 'undefined') {
    window._cachedValidTransactions = null;
    window._cachedFilteredTransactions = null;
  }
}

function getStudentById(id) {
  if (id === null || id === undefined) return null;
  ensurePerformanceIndices();
  return _idxStudentById.get(Number(id)) || null;
}

/**
 * Evaluates whether a student is currently active and eligible.
 * Excludes Inactive, Left School, School Left, Alumni, Deleted, Archived, Transferred, Void, Promoted.
 */
function isStudentActive(s) {
  if (!s || typeof s !== 'object') return false;
  const st = String(s.status || 'Active').trim();
  if (st === 'Inactive' || 
      st === 'Left School' || 
      st === 'School Left' || 
      st === 'Alumni' || 
      st === 'Deleted' || 
      st === 'Archived' || 
      st === 'Transferred' || 
      st === 'Void' ||
      st === 'Promoted') {
    return false;
  }
  return true;
}

/**
 * Helper to normalize session string (handles en-dash, em-dash, hyphens uniformly)
 */
function normalizeSessionName(str) {
  if (!str) return '';
  return String(str).trim().replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-');
}

/**
 * Checks if a student belongs to a specific academic session.
 * If targetSession is null/undefined or 'all', returns true.
 * Defaults student session to currentSession if s.session is omitted.
 */
function isStudentInSession(s, targetSession) {
  if (!s || typeof s !== 'object') return false;
  if (!targetSession || targetSession === 'all') return true;
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const studentSession = s.session || curSess;
  return normalizeSessionName(studentSession) === normalizeSessionName(targetSession);
}

/**
 * Shared, reliable single source of truth for active eligible students.
 * @param {string} [targetSession] - Optional academic session name (e.g. '2026–27'). If omitted or 'all', returns all active students.
 */
function getActiveStudents(targetSession = null) {
  ensurePerformanceIndices();
  if (!_activeStudentsCache) {
    _activeStudentsCache = (DB.students || []).filter(s => isStudentActive(s));
  }
  if (!targetSession || targetSession === 'all') {
    return _activeStudentsCache;
  }
  return _activeStudentsCache.filter(s => isStudentInSession(s, targetSession));
}

/**
 * Shared, reliable student count function for Dashboard, Academic Sessions, etc.
 * @param {string} [targetSession] - Optional academic session name (e.g. '2026–27').
 */
function getActiveStudentCount(targetSession = null) {
  return getActiveStudents(targetSession).length;
}

if (typeof window !== 'undefined') {
  window.isStudentActive = isStudentActive;
  window.isStudentInSession = isStudentInSession;
  window.getActiveStudents = getActiveStudents;
  window.getActiveStudentCount = getActiveStudentCount;
}

// Helper: Parse session string (e.g. "2026–27" or "2026-27") into [startYear, endYear]
function parseSessionYears(sessStr) {
  const s = String(sessStr || '2026–27');
  const nums = s.match(/\d{4}/g);
  if (nums && nums.length >= 2) {
    return [parseInt(nums[0]), parseInt(nums[1])];
  }
  if (nums && nums.length === 1) {
    const yr = parseInt(nums[0]);
    return [yr, yr + 1];
  }
  return [2026, 2027];
}

// Helper: Escape HTML special characters for safe markup insertion
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Helper: Get chronological sort key (year * 100 + monthIndex)
function getFeeYearMonthSortKey(mo, yr) {
  const y = parseInt(yr) || 0;
  const mIdx = MONTHS_LIST.indexOf(mo);
  const sysIdx = mIdx >= 0 ? (mIdx < 9 ? mIdx + 4 : mIdx - 8) : 1;
  return y * 100 + sysIdx;
}

// Helper: Map a (month, year) billing period to its academic session string (e.g. April 2026 -> "2026–27", March 2027 -> "2026–27")
function getAcademicSessionForPeriod(mo, yr) {
  const y = parseInt(yr);
  if (isNaN(y)) return '';
  const mIdx = MONTHS_LIST.indexOf(mo);
  if (mIdx < 0) return '';
  // April..December belong to start year y (e.g., April 2026 belongs to 2026–27)
  // January..March belong to session starting in (y - 1) (e.g., March 2027 belongs to 2026–27)
  const startY = (mIdx < 9) ? y : y - 1;
  const endY = startY + 1;
  const endSuffix = String(endY).slice(-2);
  return `${startY}–${endSuffix}`;
}

// Helper: Determine if a fee for (month, year) belongs to the specified academic session
function isFeeInAcademicSession(mo, yr, sessionStr) {
  const [startY, endY] = parseSessionYears(sessionStr);
  const y = parseInt(yr);
  if (isNaN(y)) return false;
  const mIdx = MONTHS_LIST.indexOf(mo);
  if (mIdx < 0) return false;

  // April..December must have year === startY
  if (mIdx < 9) return y === startY;
  // January..March must have year === endY
  return y === endY;
}

// Helper: Determine if a fee for (month, year) is currently overdue/due for the current academic session
function isFeeRecordCurrentlyDue(mo, yr, currentSessionStr = null) {
  const sess = currentSessionStr || (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(sess);
  const y = parseInt(yr);
  if (isNaN(y)) return false;

  const mIdx = MONTHS_LIST.indexOf(mo);
  if (mIdx < 0) return false;

  // STRICT RULE: The current-session pending dues must ONLY include records
  // that belong to the active academic session (April startY through March endY).
  // Historical sessions (earlier years) and future sessions (later years) are excluded.
  if (!isFeeInAcademicSession(mo, y, sess)) {
    return false;
  }

  // Session must have reached its configured start date or be active
  if (!hasAcademicSessionStarted(sess)) {
    return false;
  }

  // For the current academic session, check if the billing month has arrived according to today's date.
  const today = new Date();
  const curCalYear = today.getFullYear();
  const curCalMonthIdx = today.getMonth(); // 0 = Jan, 3 = April, 9 = Oct

  // Sort key comparison:
  const feeSortKey = getFeeYearMonthSortKey(mo, y);
  const currentSortKey = curCalYear * 100 + (curCalMonthIdx + 1);

  // If the fee billing month has arrived or passed in current calendar time, it is due
  return feeSortKey <= currentSortKey;
}

// Helper: Determine accurate status for a fee obligation ('Paid', 'Partial', 'Due', 'Overdue', 'Upcoming')
function getFeePeriodStatus(feeObj, mo, yr, sessionStr = null) {
  if (feeObj && feeObj.paid) {
    return { status: 'Paid', label: 'Paid ✓', chipClass: 'cg', isUpcoming: false, isDue: false, isOverdue: false, isPaid: true, isPartial: false };
  }
  const amt = Number(feeObj?.amount) || 0;
  const disc = Number(feeObj?.discount) || 0;
  const partialPaid = Number(feeObj?.partialPaid) || 0;
  const rem = (feeObj?.partialRemaining !== undefined && feeObj?.partialRemaining !== null)
    ? Number(feeObj.partialRemaining)
    : Math.max(0, amt - disc - partialPaid);

  if ((partialPaid > 0 || disc > 0) && rem > 0) {
    return {
      status: 'Partial',
      label: `Partial (₹${rem.toLocaleString('en-IN')})`,
      chipClass: 'cy',
      isUpcoming: false,
      isDue: true,
      isOverdue: false,
      isPaid: false,
      isPartial: true,
      remainingAmount: rem
    };
  }

  const sess = sessionStr || (DB.settings && DB.settings.currentSession) || '2026–27';
  const today = new Date();
  const curCalYear = today.getFullYear();
  const curCalMonthIdx = today.getMonth(); // 0 = Jan, 9 = Oct
  const feeSortKey = getFeeYearMonthSortKey(mo, yr);
  const currentMonthSortKey = curCalYear * 100 + (curCalMonthIdx + 1);

  if (!hasAcademicSessionStarted(sess) || feeSortKey > currentMonthSortKey) {
    return { status: 'Upcoming', label: 'Upcoming', chipClass: 'cgr', isUpcoming: true, isDue: false, isOverdue: false, isPaid: false, isPartial: false };
  } else if (feeSortKey === currentMonthSortKey) {
    return { status: 'Due', label: 'Due', chipClass: 'cr', isUpcoming: false, isDue: true, isOverdue: false, isPaid: false, isPartial: false };
  } else {
    return { status: 'Overdue', label: 'Overdue', chipClass: 'cr', isUpcoming: false, isDue: true, isOverdue: true, isPaid: false, isPartial: false };
  }
}

// Helper: Check if an exam fee for student, month, year has already been paid (prevent duplicate charging)
function isExamFeeAlreadyPaid(studentId, mo, yr) {
  const key = `${studentId}_${mo}_${yr}`;
  const fees = DB.fees && DB.fees[key];
  if (Array.isArray(fees)) {
    const ef = fees.find(f => f.type === 'Exam Fee');
    if (ef && ef.paid) return true;
  }
  ensurePerformanceIndices();
  const stPayments = _idxPaymentsByStudent.get(Number(studentId)) || _idxPaymentsByStudent.get(String(studentId));
  if (stPayments) {
    const hasPaid = stPayments.some(p =>
      Array.isArray(p.items) &&
      p.items.some(it => it.type === 'Exam Fee' && it.month === mo && Number(it.year) === Number(yr))
    );
    if (hasPaid) return true;
  }
  return false;
}

// Helper: Get admission fee payment record for a student in a specific academic session
function getStudentAdmissionFeePaymentRecord(studentId, sessionStr = null) {
  const curSess = sessionStr || (DB.settings && DB.settings.currentSession) || '2026–27';
  let record = null;
  ensurePerformanceIndices();

  const sidNum = Number(studentId);
  const stFees = _idxFeesByStudent.get(sidNum) || [];
  for (let i = 0; i < stFees.length; i++) {
    const { key: k, arr } = stFees[i];
    const parts = k.split('_');
    if (isFeeInAcademicSession(parts[1], parts[2], curSess)) {
      const af = arr.find(f => f.type === 'Admission Fee' && f.paid);
      if (af) {
        let isRev = false;
        if (af.receiptNo) {
          const stPayments = _idxPaymentsByStudent.get(sidNum);
          if (stPayments) isRev = stPayments.some(p => p.receiptNo === af.receiptNo && p.reversed);
        }
        if (!isRev) {
          record = {
            paid: true,
            receiptNo: af.receiptNo || '–',
            date: af.date || '–',
            amount: Number(af.amount) || 0,
            mode: af.mode || 'Cash'
          };
          break;
        }
      }
    }
  }

  if (!record) {
    const stPayments = _idxPaymentsByStudent.get(sidNum);
    if (stPayments) {
      const p = stPayments.find(p => {
        const sessMatches = p.session ? (p.session === curSess || p.session.replace(/[-–]/g, '-') === curSess.replace(/[-–]/g, '-')) : false;
        if (Array.isArray(p.items) && p.items.length > 0) {
          return p.items.some(it => {
            if (it.type !== 'Admission Fee') return false;
            if (sessMatches) return true;
            if (it.year) return isFeeInAcademicSession(it.month || 'April', it.year, curSess);
            if (p.date) {
              const yr = parseInt(p.date.split('-')[0]);
              return isFeeInAcademicSession(p.month || 'April', yr, curSess);
            }
            return false;
          });
        }

        if (p.category === 'Admission Fee') {
          if (sessMatches) return true;
          if (p.year) return isFeeInAcademicSession(p.month || 'April', p.year, curSess);
          if (p.date) {
            const yr = parseInt(p.date.split('-')[0]);
            return isFeeInAcademicSession(p.month || 'April', yr, curSess);
          }
        }

        return false;
      });

      if (p) {
        const admItem = Array.isArray(p.items) ? p.items.find(it => it.type === 'Admission Fee') : null;
        record = {
          paid: true,
          receiptNo: p.receiptNo || '–',
          date: p.date || '–',
          amount: admItem ? (Number(admItem.paidAmount) || Number(admItem.baseAmount) || Number(p.amount)) : Number(p.amount),
          mode: p.mode || 'Cash'
        };
      }
    }
  }

  return record;
}

// Helper: Check if an admission fee has already been paid for the active academic session
function isAdmissionFeeAlreadyPaid(studentId, sessionStr = null) {
  return getStudentAdmissionFeePaymentRecord(studentId, sessionStr) !== null;
}

// Helper: Determine if an academic session has reached its configured start date or is currently active
function hasAcademicSessionStarted(sessionStr, todayStr = null) {
  if (!sessionStr) return false;
  const curActiveSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const normSess = String(sessionStr).replace(/[-–]/g, '-');
  const normActive = String(curActiveSess).replace(/[-–]/g, '-');

  // If this session is the currently active academic session, it is active/started
  if (normSess === normActive) return true;

  // Check configured session start date in DB.sessions
  const sessObj = (DB.sessions || []).find(x => x.name && String(x.name).replace(/[-–]/g, '-') === normSess);
  let startDate = '';
  if (sessObj && sessObj.startDate) {
    startDate = sessObj.startDate;
  } else {
    const [startY] = parseSessionYears(sessionStr);
    startDate = `${startY}-04-01`;
  }

  const today = todayStr || new Date().toISOString().split('T')[0];
  return today >= startDate;
}

// Helper: Determine accurate status for a student's admission fee in an academic session
function getStudentAdmissionFeeStatus(studentId, sessionStr = null, todayStr = null) {
  const s = getStudentById(studentId) || (DB.students || []).find(x => String(x.id) === String(studentId));
  const curSess = sessionStr || s?.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const cfg = s ? getStudentFeeConfig(s.id) : {};
  const struct = (s && DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { admission: 500 };
  const totalAmt = (cfg.customAdmission !== null && cfg.customAdmission !== undefined && cfg.customAdmission !== '' && !isNaN(Number(cfg.customAdmission)))
    ? Number(cfg.customAdmission) : (struct.admission || 500);

  if (cfg.admission === false) {
    return {
      status: 'N/A',
      label: 'N/A',
      color: 'var(--txt2)',
      chipClass: 'cgr',
      isUpcoming: false,
      isDue: false,
      isPaid: false,
      isPartial: false,
      amount: 0,
      remainingAmount: 0,
      receiptNo: '–'
    };
  }

  // 1. Check for valid payment record
  const payRecord = getStudentAdmissionFeePaymentRecord(studentId, curSess);
  if (payRecord && payRecord.paid) {
    return {
      status: 'Paid',
      label: 'Paid ✓',
      color: 'var(--grn)',
      chipClass: 'cg',
      isUpcoming: false,
      isDue: false,
      isPaid: true,
      isPartial: false,
      amount: payRecord.amount || totalAmt,
      remainingAmount: 0,
      receiptNo: payRecord.receiptNo || '–',
      date: payRecord.date || '',
      mode: payRecord.mode || 'Cash'
    };
  }

  // 2. Check for partial payment in DB.fees
  const [startY] = parseSessionYears(curSess);
  const feeKey = `${studentId}_April_${startY}`;
  const feesArr = DB.fees && DB.fees[feeKey];
  let partialPaid = 0;
  let partialRem = totalAmt;
  let partialReceipt = '–';

  if (Array.isArray(feesArr)) {
    const af = feesArr.find(f => f.type === 'Admission Fee');
    if (af) {
      if (Number(af.partialPaid) > 0 && !af.paid) {
        partialPaid = Number(af.partialPaid);
        partialRem = (af.partialRemaining !== undefined && af.partialRemaining !== null)
          ? Number(af.partialRemaining)
          : Math.max(0, totalAmt - partialPaid);
        if (af.receiptNo) partialReceipt = af.receiptNo;
      }
    }
  }

  if (partialPaid > 0 && partialRem > 0) {
    return {
      status: 'Partial',
      label: `Partial (₹${partialRem.toLocaleString('en-IN')})`,
      color: 'var(--ylw)',
      chipClass: 'cy',
      isUpcoming: false,
      isDue: true,
      isPaid: false,
      isPartial: true,
      amount: totalAmt,
      paidAmount: partialPaid,
      remainingAmount: partialRem,
      receiptNo: partialReceipt
    };
  }

  // 3. Check if academic session has started using configured session start date
  const started = hasAcademicSessionStarted(curSess, todayStr);
  if (!started) {
    return {
      status: 'Upcoming',
      label: 'Upcoming',
      color: 'var(--txt2)',
      chipClass: 'cb',
      isUpcoming: true,
      isDue: false,
      isPaid: false,
      isPartial: false,
      amount: totalAmt,
      remainingAmount: totalAmt,
      receiptNo: '–'
    };
  }

  // 4. Session is active or has reached its start date and fee is unpaid => Due
  return {
    status: 'Due',
    label: 'Due',
    color: 'var(--red)',
    chipClass: 'cr',
    isUpcoming: false,
    isDue: true,
    isPaid: false,
    isPartial: false,
    amount: totalAmt,
    remainingAmount: totalAmt,
    receiptNo: '–'
  };
}

// Helper: Get structured academic session enrollments for a student
function getStudentEnrollments(s) {
  if (!s) return [];
  if (!Array.isArray(s.enrollments)) s.enrollments = [];

  // Reconcile from academicHistory: process chronologically so later promotions update prior classes
  if (Array.isArray(s.academicHistory) && s.academicHistory.length > 0) {
    const sortedHist = [...s.academicHistory].sort((a, b) => {
      const tA = a.promotedDate ? new Date(a.promotedDate).getTime() : 0;
      const tB = b.promotedDate ? new Date(b.promotedDate).getTime() : 0;
      return tA - tB;
    });

    sortedHist.forEach(h => {
      if (!h.session) return;
      const existing = s.enrollments.find(e => e.session === h.session);
      if (existing) {
        // Update to the latest verified class and section from academicHistory
        if (h.cls) existing.cls = h.cls;
        if (h.section) existing.section = h.section;
        if (h.promotedDate) existing.enrolledAt = h.promotedDate;
        if (existing.status !== 'Repeated' && existing.status !== 'Left School') {
          existing.status = 'Promoted';
        }
      } else {
        s.enrollments.push({
          session: h.session,
          cls: h.cls,
          section: h.section || 'A',
          status: 'Promoted',
          enrolledAt: h.promotedDate || s.admissionDate || new Date().toISOString()
        });
      }
    });
  }

  // Ensure current active enrollment is present
  const curSess = s.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  let curEnr = s.enrollments.find(e => e.session === curSess);
  if (!curEnr) {
    curEnr = {
      session: curSess,
      cls: s.cls,
      section: s.section || 'A',
      status: s.status || 'Active',
      enrolledAt: s.admissionDate || new Date().toISOString()
    };
    s.enrollments.push(curEnr);
  } else {
    if (s.cls) curEnr.cls = s.cls;
    if (s.section) curEnr.section = s.section;
    curEnr.status = s.status || 'Active';
  }

  // Deduplicate enrollments by session keeping the latest verified record
  const deduped = new Map();
  s.enrollments.forEach(e => {
    if (e.session) deduped.set(e.session, e);
  });
  s.enrollments = Array.from(deduped.values());

  // Sort enrollments chronologically
  s.enrollments.sort((a, b) => {
    const [stA] = parseSessionYears(a.session);
    const [stB] = parseSessionYears(b.session);
    return (stA || 0) - (stB || 0);
  });

  return s.enrollments;
}

// Helper: Determine the start year of student's admission session
function getStudentAdmissionSessionYears(s) {
  if (!s) return 2026;
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [curStartY] = parseSessionYears(curSess);

  if (s.admissionDate) {
    const d = new Date(s.admissionDate);
    if (!isNaN(d.getTime())) {
      const y = d.getFullYear();
      const m = d.getMonth(); // 0=Jan..2=Mar, 3=Apr...
      return m >= 3 ? y : y - 1;
    }
  }
  if (Array.isArray(s.enrollments) && s.enrollments.length > 0) {
    const enrStarts = s.enrollments.map(e => {
      const [st] = parseSessionYears(e.session);
      return isNaN(st) ? Infinity : st;
    });
    const minEnr = Math.min(...enrStarts);
    if (minEnr !== Infinity) return minEnr;
  }
  if (Array.isArray(s.academicHistory) && s.academicHistory.length > 0) {
    const pastStarts = s.academicHistory.map(h => {
      const [st] = parseSessionYears(h.session);
      return isNaN(st) ? Infinity : st;
    });
    const minPast = Math.min(...pastStarts);
    if (minPast !== Infinity) return minPast;
  }
  if (s.session) {
    const [adStart] = parseSessionYears(s.session);
    if (!isNaN(adStart)) return adStart;
  }
  return curStartY;
}

// Helper: Determine if a billing period (mo, yr) is a valid fee obligation for a student
function isPeriodValidForStudent(s, mo, yr) {
  if (!s) return false;
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const studentSess = s.session || curSess;
  const y = parseInt(yr);
  if (isNaN(y)) return false;
  const mIdx = MONTHS_LIST.indexOf(mo);
  if (mIdx < 0) return false;

  // 1. Full Academic Session Rule:
  // For the student's active enrolled session, all 12 months (April–March) are valid fee obligations
  if (isFeeInAcademicSession(mo, y, studentSess)) {
    return true;
  }

  // Also valid for the application's global active session
  if (isFeeInAcademicSession(mo, y, curSess)) {
    return true;
  }

  // 2. Historical academic session rules (prior to student/active session)
  const [curStartY] = parseSessionYears(curSess);
  const [stStartY] = parseSessionYears(studentSess);
  const minActiveStart = Math.min(curStartY, stStartY);

  const feeStartY = (mIdx < 9) ? y : y - 1;
  if (feeStartY < minActiveStart) {
    const sessLabel = `${feeStartY}–${String(feeStartY + 1).slice(-2)}`;
    const sessLabelAlt = `${feeStartY}-${String(feeStartY + 1).slice(-2)}`;
    const studentPastSessions = (s.academicHistory || []).map(h => h.session).filter(Boolean);
    if (Array.isArray(s.enrollments)) {
      s.enrollments.forEach(e => { if (e.session) studentPastSessions.push(e.session); });
    }
    const admStartY = getStudentAdmissionSessionYears(s);
    const isVerified = studentPastSessions.some(ps => ps === sessLabel || ps === sessLabelAlt) || (admStartY <= feeStartY);
    if (!isVerified) {
      return false;
    }
    const key = `${s.id}_${mo}_${y}`;
    return DB.fees && Array.isArray(DB.fees[key]) && DB.fees[key].length > 0;
  }

  // Outside active session and no valid saved records
  return false;
}

// ============================================================
// CONSECUTIVE MONTH & PERIOD GROUPING HELPERS
// ============================================================
function areMonthsConsecutive(mo1, yr1, mo2, yr2) {
  const y1 = parseInt(yr1);
  const y2 = parseInt(yr2);
  const idx1 = MONTHS_LIST.indexOf(mo1);
  const idx2 = MONTHS_LIST.indexOf(mo2);
  if (idx1 < 0 || idx2 < 0 || isNaN(y1) || isNaN(y2)) return false;

  // April through November (indices 0..7) -> Next month is in the same year
  if (idx1 < 8) {
    return idx2 === idx1 + 1 && y2 === y1;
  }
  // December (index 8) -> Next month is January (index 9) in the following calendar year
  else if (idx1 === 8) {
    return idx2 === 9 && y2 === y1 + 1;
  }
  // January through February (indices 9..10) -> Next month is in the same calendar year
  else if (idx1 < 11) {
    return idx2 === idx1 + 1 && y2 === y1;
  }
  return false;
}

function formatConsecutivePeriodRange(startMo, startYr, endMo, endYr) {
  const y1 = parseInt(startYr);
  const y2 = parseInt(endYr);
  if (startMo === endMo && y1 === y2) {
    return `${startMo} ${y1}`;
  }
  if (y1 === y2) {
    return `${startMo.slice(0, 3)}–${endMo.slice(0, 3)} ${y1}`;
  }
  return `${startMo.slice(0, 3)} ${y1}–${endMo.slice(0, 3)} ${y2}`;
}

function groupFeeItemsByPeriod(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const schoolItems = [];
  const otherItems = [];

  items.forEach(it => {
    const isSchool = it.type === 'School Fee' || it.type === 'Tuition Fee' || it.type === 'Tuition';
    if (isSchool && it.month && it.year) {
      schoolItems.push(it);
    } else {
      otherItems.push(it);
    }
  });

  const grouped = [];

  if (schoolItems.length > 0) {
    // Sort school fee items by academic session order
    schoolItems.sort((a, b) => {
      const yA = parseInt(a.year) || 0;
      const yB = parseInt(b.year) || 0;
      if (yA !== yB) return yA - yB;
      return MONTHS_LIST.indexOf(a.month) - MONTHS_LIST.indexOf(b.month);
    });

    let currentGroup = null;

    schoolItems.forEach(it => {
      const itAmt = Number(it.paidAmount !== undefined ? it.paidAmount : (it.baseAmount !== undefined ? it.baseAmount : it.amount)) || 0;
      if (!currentGroup) {
        currentGroup = {
          type: 'School Fee',
          startMo: it.month,
          startYr: it.year,
          endMo: it.month,
          endYr: it.year,
          amount: itAmt,
          months: [it.month]
        };
      } else {
        if (areMonthsConsecutive(currentGroup.endMo, currentGroup.endYr, it.month, it.year)) {
          currentGroup.endMo = it.month;
          currentGroup.endYr = it.year;
          currentGroup.amount += itAmt;
          currentGroup.months.push(it.month);
        } else {
          currentGroup.period = formatConsecutivePeriodRange(currentGroup.startMo, currentGroup.startYr, currentGroup.endMo, currentGroup.endYr);
          grouped.push(currentGroup);
          currentGroup = {
            type: 'School Fee',
            startMo: it.month,
            startYr: it.year,
            endMo: it.month,
            endYr: it.year,
            amount: itAmt,
            months: [it.month]
          };
        }
      }
    });

    if (currentGroup) {
      currentGroup.period = formatConsecutivePeriodRange(currentGroup.startMo, currentGroup.startYr, currentGroup.endMo, currentGroup.endYr);
      grouped.push(currentGroup);
    }
  }

  otherItems.forEach(it => {
    const itAmt = Number(it.paidAmount !== undefined ? it.paidAmount : (it.baseAmount !== undefined ? it.baseAmount : it.amount)) || 0;
    let periodText = '';
    if (it.month && it.year) {
      periodText = `${it.month} ${it.year}`;
    } else {
      periodText = it.period || it.type || '–';
    }
    grouped.push({
      type: it.type || 'Fee',
      period: periodText,
      amount: itAmt,
      original: it
    });
  });

  return grouped;
}

function getTransactionSummaryPeriod(tx, precomputedGrp = null) {
  if (Array.isArray(tx.items) && tx.items.length > 0) {
    const grp = precomputedGrp || groupFeeItemsByPeriod(tx.items);
    if (grp.length === 1) {
      return grp[0].period;
    }
    return grp.map(g => {
      if (g.type === 'School Fee') return g.period;
      if (g.type === 'Exam Fee') return `Exam (${g.period})`;
      if (g.type === 'Admission Fee') return `Adm (${g.period})`;
      if (g.type === 'Previous Arrears' || g.type === 'Previous Session Arrears') return 'Arrears';
      return g.period;
    }).join(', ');
  }
  return tx.period || '–';
}

function groupPendingFeeDues(rawRows) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];
  const studentMap = new Map();
  rawRows.forEach(r => {
    if (!studentMap.has(r.studentId)) {
      studentMap.set(r.studentId, []);
    }
    studentMap.get(r.studentId).push(r);
  });

  const finalRows = [];

  studentMap.forEach((studentRows) => {
    const schoolRows = [];
    const otherRows = [];

    studentRows.forEach(r => {
      if ((r.feeType === 'School Fee' || r.feeType === 'Tuition Fee') && !r.isArrears && r.mo && r.yr) {
        schoolRows.push(r);
      } else {
        otherRows.push(r);
      }
    });

    if (schoolRows.length > 0) {
      schoolRows.sort((a, b) => {
        const yA = parseInt(a.yr) || 0;
        const yB = parseInt(b.yr) || 0;
        if (yA !== yB) return yA - yB;
        return MONTHS_LIST.indexOf(a.mo) - MONTHS_LIST.indexOf(b.mo);
      });

      let curGroup = null;

      schoolRows.forEach(sr => {
        if (!curGroup) {
          curGroup = {
            ...sr,
            startMo: sr.mo,
            startYr: sr.yr,
            endMo: sr.mo,
            endYr: sr.yr,
            amount: sr.amount,
            months: [sr.mo]
          };
        } else {
          if (areMonthsConsecutive(curGroup.endMo, curGroup.endYr, sr.mo, sr.yr)) {
            curGroup.endMo = sr.mo;
            curGroup.endYr = sr.yr;
            curGroup.amount += sr.amount;
            curGroup.months.push(sr.mo);
          } else {
            curGroup.period = formatConsecutivePeriodRange(curGroup.startMo, curGroup.startYr, curGroup.endMo, curGroup.endYr);
            curGroup.displayPeriod = curGroup.period;
            curGroup.mo = curGroup.period;
            curGroup.yr = '';
            finalRows.push(curGroup);

            curGroup = {
              ...sr,
              startMo: sr.mo,
              startYr: sr.yr,
              endMo: sr.mo,
              endYr: sr.yr,
              amount: sr.amount,
              months: [sr.mo]
            };
          }
        }
      });

      if (curGroup) {
        curGroup.period = formatConsecutivePeriodRange(curGroup.startMo, curGroup.startYr, curGroup.endMo, curGroup.endYr);
        curGroup.displayPeriod = curGroup.period;
        curGroup.mo = curGroup.period;
        curGroup.yr = '';
        finalRows.push(curGroup);
      }
    }

    otherRows.forEach(or => {
      let period = '';
      if (or.isArrears) {
        period = 'Previous Session Arrears';
      } else if (or.mo && or.yr) {
        period = `${or.mo} ${or.yr}`;
      } else {
        period = or.mo || or.feeType || '–';
      }
      finalRows.push({
        ...or,
        period: period,
        displayPeriod: period
      });
    });
  });

  return finalRows;
}

function formatFullPeriodRange(startMo, startYr, endMo, endYr) {
  const y1 = parseInt(startYr);
  const y2 = parseInt(endYr);
  if (startMo === endMo && y1 === y2) {
    return `${startMo} ${y1}`;
  }
  if (y1 === y2) {
    return `${startMo}–${endMo} ${y1}`;
  }
  return `${startMo} ${y1}–${endMo} ${y2}`;
}

function getConsolidatedPendingStudents(rawRows, targetSession = null) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];
  const curSess = targetSession || (DB.settings && DB.settings.currentSession) || '2026–27';

  // Group by studentId while preserving student order
  const studentMap = new Map();
  rawRows.forEach(r => {
    if (!studentMap.has(r.studentId)) {
      studentMap.set(r.studentId, []);
    }
    studentMap.get(r.studentId).push(r);
  });

  const consolidatedList = [];

  studentMap.forEach((studentRows, studentId) => {
    const s = (DB.students || []).find(st => st.id === studentId) || studentRows[0];
    const breakdown = [];
    let totalAmount = 0;
    const schoolRanges = [];

    // Separate School Fee vs Other fee items
    const schoolRows = [];
    const otherRows = [];

    studentRows.forEach(r => {
      if ((r.feeType === 'School Fee' || r.feeType === 'Tuition Fee') && !r.isArrears && r.mo && r.yr) {
        schoolRows.push(r);
      } else {
        otherRows.push(r);
      }
    });

    // 1. Group consecutive School Fee months into ranges (e.g., April–October 2026)
    if (schoolRows.length > 0) {
      schoolRows.sort((a, b) => {
        const yA = parseInt(a.yr) || 0;
        const yB = parseInt(b.yr) || 0;
        if (yA !== yB) return yA - yB;
        return MONTHS_LIST.indexOf(a.mo) - MONTHS_LIST.indexOf(b.mo);
      });

      let curGroup = null;

      schoolRows.forEach(sr => {
        if (!curGroup) {
          curGroup = {
            startMo: sr.mo,
            startYr: sr.yr,
            endMo: sr.mo,
            endYr: sr.yr,
            amount: sr.amount
          };
        } else {
          if (areMonthsConsecutive(curGroup.endMo, curGroup.endYr, sr.mo, sr.yr)) {
            curGroup.endMo = sr.mo;
            curGroup.endYr = sr.yr;
            curGroup.amount += sr.amount;
          } else {
            const periodStr = formatFullPeriodRange(curGroup.startMo, curGroup.startYr, curGroup.endMo, curGroup.endYr);
            schoolRanges.push(periodStr);
            breakdown.push({
              category: 'School Fee',
              period: periodStr,
              amount: curGroup.amount
            });
            totalAmount += curGroup.amount;

            curGroup = {
              startMo: sr.mo,
              startYr: sr.yr,
              endMo: sr.mo,
              endYr: sr.yr,
              amount: sr.amount
            };
          }
        }
      });

      if (curGroup) {
        const periodStr = formatFullPeriodRange(curGroup.startMo, curGroup.startYr, curGroup.endMo, curGroup.endYr);
        schoolRanges.push(periodStr);
        breakdown.push({
          category: 'School Fee',
          period: periodStr,
          amount: curGroup.amount
        });
        totalAmount += curGroup.amount;
      }
    }

    // 2. Exam Fee, Admission Fee, and Previous Session Arrears
    otherRows.forEach(or => {
      let period = '';
      if (or.isArrears) {
        const sessPart = or.arrearSession ? `Session ${or.arrearSession}` : (or.yr && or.yr !== 'Arrears' ? `Session ${or.yr}` : 'Previous Session');
        if (or.isUnallocated || (or.feeType && or.feeType.includes('Unallocated')) || or.arrearPeriod === 'Historical period unavailable') {
          period = `${sessPart} (Unallocated)`;
        } else {
          const periodPart = or.arrearPeriod || (or.mo && or.mo !== 'Previous Session' ? or.mo : '');
          period = periodPart ? `${sessPart} — ${periodPart}` : sessPart;
        }
      } else if (or.feeType === 'Admission Fee') {
        period = `Session ${curSess}`;
      } else if (or.mo && or.yr) {
        period = `${or.mo} ${or.yr}`;
      } else {
        period = or.mo || or.feeType || '–';
      }
      breakdown.push({
        category: or.feeType,
        period: period,
        amount: or.amount
      });
      totalAmount += or.amount;
    });

    let duePeriod = '';
    if (schoolRanges.length > 0) {
      duePeriod = schoolRanges.join(', ');
    } else if (breakdown.length > 0) {
      duePeriod = breakdown[0].period;
    } else {
      duePeriod = `Session ${curSess}`;
    }

    consolidatedList.push({
      studentId: studentId,
      admno: s.admno,
      name: s.name,
      cls: s.cls,
      section: s.section || 'A',
      father: s.father || '–',
      phone: s.phone || '–',
      duePeriod: duePeriod,
      breakdown: breakdown,
      totalAmount: totalAmount,
      amount: totalAmount
    });
  });

  return consolidatedList;
}

// Default Schema Definition
let DB = {
  settings: {
    schoolName: 'School Management System',
    schoolAddr: 'Amanpur (Kasganj), Uttar Pradesh',
    schoolPhone: '9528371785',
    schoolLogo: '',
    currentSession: '2026–27',
    admissionPrefix: '',
    receiptPrefix: 'REC-',
    principalName: 'Tanmay Soni'
  },
  sessions: [
    { name: '2026–27', active: true, createdAt: new Date().toISOString() },
    { name: '2027–28', active: false, createdAt: new Date().toISOString() }
  ],
  feeStructures: {
    'NC':  { tuition: 350, transport: 300, admission: 500 },
    'LKG': { tuition: 350, transport: 300, admission: 500 },
    'UKG': { tuition: 350, transport: 300, admission: 500 },
    '1':   { tuition: 400, transport: 300, admission: 500 },
    '2':   { tuition: 400, transport: 300, admission: 500 },
    '3':   { tuition: 400, transport: 300, admission: 500 },
    '4':   { tuition: 400, transport: 300, admission: 500 },
    '5':   { tuition: 400, transport: 300, admission: 500 },
    '6':   { tuition: 450, transport: 300, admission: 500 },
    '7':   { tuition: 450, transport: 300, admission: 500 },
    '8':   { tuition: 450, transport: 300, admission: 500 },
    '9':   { tuition: 500, transport: 300, admission: 500 },
    '10':  { tuition: 500, transport: 300, admission: 500 },
    '11':  { tuition: 550, transport: 300, admission: 500 },
    '12':  { tuition: 550, transport: 300, admission: 500 }
  },
  classSections: {
    'NC':  [{ name: 'A', teacher: '' }],
    'LKG': [{ name: 'A', teacher: '' }],
    'UKG': [{ name: 'A', teacher: '' }],
    '1':   [{ name: 'A', teacher: '' }],
    '2':   [{ name: 'A', teacher: '' }],
    '3':   [{ name: 'A', teacher: '' }],
    '4':   [{ name: 'A', teacher: '' }],
    '5':   [{ name: 'A', teacher: '' }],
    '6':   [{ name: 'A', teacher: '' }],
    '7':   [{ name: 'A', teacher: '' }],
    '8':   [{ name: 'A', teacher: '' }],
    '9':   [{ name: 'A', teacher: '' }],
    '10':  [{ name: 'A', teacher: '' }],
    '11':  [{ name: 'A', teacher: '' }],
    '12':  [{ name: 'A', teacher: '' }]
  },
  students: [],
  fees: {},
  feeConfig: {},
  payments: [],
  expenses: [],
  history: [],
  nextAdm: 1,
  nextReceiptSeq: 1,
  nextId: 1
};

// ============================================================
// DATA STORAGE, MIGRATION & AUTOSAVE ENGINE
// ============================================================
let isDataCorrupted = false;

async function loadDB() {
  if (isEl) {
    const d = await window.electronAPI.loadData();
    if (d && d.error === 'CORRUPTED_DATA') {
      isDataCorrupted = true;
      setSS('error');
      console.error('CRITICAL: Corrupted data file detected:', d.message);
      toast('CRITICAL ERROR: Data file is corrupted. Auto-save disabled to prevent data loss!', 'error', 10000);
      alert('CRITICAL DATA ERROR:\n\nThe school database file is corrupted and could not be loaded.\nAuto-save has been disabled to prevent data loss.\nPlease restore from a valid backup in Documents/SHIKSHA/backups/.');
      return;
    }
    if (d && d.error === 'INVALID_DATABASE') {
      isDataCorrupted = true;
      setSS('error');
      console.error('CRITICAL: Invalid database structure:', d.message);
      toast('CRITICAL ERROR: Database file has invalid structure. Auto-save disabled!', 'error', 10000);
      alert('CRITICAL DATA ERROR:\n\nThe database file school_data.json has an invalid format or missing required structures.\nAuto-save has been disabled to protect your files.\nPlease verify your database file in Documents/SHIKSHA/.');
      return;
    }
    if (d && d.error === 'DATABASE_MISSING') {
      isDataCorrupted = true;
      setSS('recovery');
      console.warn('DATABASE MISSING: Backups detected. Presenting recovery interface.');
      showMissingDatabaseRecoveryScreen(d.availableBackups || [], d.hasValidBackups !== false);
      return;
    }
    if (d && d.isFreshInstall) {
      isDataCorrupted = false;
      DB.students = [];
      DB.fees = {};
      DB.feeConfig = {};
      DB.payments = [];
      DB.expenses = [];
      DB.history = [];
      DB.settings = {
        schoolName: 'School Management System',
        schoolAddr: '',
        schoolPhone: '',
        schoolLogo: '',
        currentSession: '2026–27',
        admissionPrefix: '',
        receiptPrefix: 'REC-',
        principalName: ''
      };
      ensureDefaultState();
      applyBranding();
      saveDB(true);
      const p = await window.electronAPI.getDataPath();
      const e = document.getElementById('dpInfo');
      if (e) e.textContent = 'Data File: ' + p;
      return;
    }
    if (d && typeof d === 'object') {
      migrateExistingData(d);
    }
    const p = await window.electronAPI.getDataPath();
    const e = document.getElementById('dpInfo');
    if (e) e.textContent = 'Data File: ' + p;
  } else {
    try {
      const s = localStorage.getItem('mdc');
      if (s) {
        const d = JSON.parse(s);
        migrateExistingData(d);
      }
    } catch(err) {
      console.error(err);
    }
  }
  ensureDefaultState();
  applyBranding();
  window.DB = DB;
  invalidatePerformanceIndices();
  ensurePerformanceIndices();
}

function migrateExistingData(legacy) {
  // Preserve existing student records and fee entries
  if (Array.isArray(legacy.students)) DB.students = legacy.students;
  if (legacy.fees && typeof legacy.fees === 'object') DB.fees = legacy.fees;
  if (legacy.feeConfig && typeof legacy.feeConfig === 'object') DB.feeConfig = legacy.feeConfig;
  if (Array.isArray(legacy.expenses)) DB.expenses = legacy.expenses;
  if (Array.isArray(legacy.payments)) DB.payments = legacy.payments;
  if (Array.isArray(legacy.history)) DB.history = legacy.history;
  if (legacy.settings && typeof legacy.settings === 'object') {
    DB.settings = Object.assign({}, DB.settings, legacy.settings);
  }
  if (Array.isArray(legacy.sessions) && legacy.sessions.length) {
    DB.sessions = legacy.sessions;
  }
  if (legacy.feeStructures && typeof legacy.feeStructures === 'object') {
    DB.feeStructures = Object.assign({}, DB.feeStructures, legacy.feeStructures);
  }
  if (legacy.classSections && typeof legacy.classSections === 'object') {
    DB.classSections = Object.assign({}, DB.classSections, legacy.classSections);
  }
  if (legacy.nextAdm) DB.nextAdm = legacy.nextAdm;
  if (legacy.nextReceiptSeq) DB.nextReceiptSeq = legacy.nextReceiptSeq;
  if (legacy.nextId) DB.nextId = legacy.nextId;
  if (legacy.transport && typeof legacy.transport === 'object') {
    DB.transport = legacy.transport;
  }

  // Enrich students with modern status, session, and section if missing (preserve admissionDate unchanged)
  const curSess = DB.settings.currentSession || '2026–27';
  DB.students.forEach(s => {
    if (!s.status) s.status = 'Active';
    if (!s.session) s.session = curSess;
    if (!s.section) s.section = 'A';
    if (!s.academicHistory) s.academicHistory = [];
    getStudentEnrollments(s);
  });

  // Ensure feeConfig backward compatibility
  if (!DB.feeConfig) DB.feeConfig = {};
  Object.keys(DB.feeConfig).forEach(sid => {
    const cfg = DB.feeConfig[sid];
    if (cfg && typeof cfg === 'object') {
      if (cfg.transportEnabled === undefined) cfg.transportEnabled = (cfg.transport !== false);
      if (cfg.transport === undefined) cfg.transport = cfg.transportEnabled;
      if (cfg.examFee === undefined) cfg.examFee = 200;
      if (cfg.examEnabled === undefined) cfg.examEnabled = true;
      if (cfg.advanceBalance === undefined) cfg.advanceBalance = 0;
      if (cfg.previousArrears === undefined) cfg.previousArrears = 0;
    }
  });
}

function ensureDefaultState() {
  if (!DB.settings) DB.settings = {};
  if (!DB.settings.schoolName) DB.settings.schoolName = 'School Management System';
  if (!DB.settings.currentSession) DB.settings.currentSession = '2026–27';
  if (!DB.settings.receiptPrefix) DB.settings.receiptPrefix = 'REC-';
  if (!DB.settings.principalName) DB.settings.principalName = '';
  if (!DB.settings.schoolLogo || DB.settings.schoolLogo === 'logo.png') {
    DB.settings.schoolLogo = '';
  }

  CLASSES.forEach(c => {
    if (!DB.feeStructures[c]) DB.feeStructures[c] = { tuition: 400, transport: 300, admission: 500, examFee: 200 };
    else if (!DB.feeStructures[c].examFee) DB.feeStructures[c].examFee = 200;
    if (!DB.classSections[c] || !DB.classSections[c].length) DB.classSections[c] = [{ name: 'A', teacher: '' }];
  });

  if (!DB.nextAdm || isNaN(parseInt(DB.nextAdm, 10))) {
    const maxIssued = typeof getMaxIssuedAdmissionNumber === 'function' ? getMaxIssuedAdmissionNumber() : 0;
    DB.nextAdm = (maxIssued > 0) ? (maxIssued + 1) : 1;
  }
  if (!DB.nextReceiptSeq || isNaN(parseInt(DB.nextReceiptSeq, 10))) {
    const maxReceiptIssued = typeof getMaxIssuedReceiptNumber === 'function' ? getMaxIssuedReceiptNumber() : 0;
    DB.nextReceiptSeq = (maxReceiptIssued > 0) ? (maxReceiptIssued + 1) : 1;
  }
  if (!DB.nextId) DB.nextId = (DB.students.length ? Math.max(...DB.students.map(s => s.id || 0)) + 1 : 1);
  if (!DB.transport || typeof DB.transport !== 'object') {
    DB.transport = {
      stops: [],
      assignments: {},
      payments: [],
      nextReceiptSeq: 1
    };
  }
  if (!Array.isArray(DB.transport.stops)) DB.transport.stops = [];
  if (!DB.transport.assignments || typeof DB.transport.assignments !== 'object') DB.transport.assignments = {};
  if (!Array.isArray(DB.transport.payments)) DB.transport.payments = [];
  if (typeof DB.transport.nextReceiptSeq !== 'number') DB.transport.nextReceiptSeq = 1;
  sanitizeTransportDatabase(DB);
  determineActiveAcademicSession();
}

// Validate whether a transport payment record is a genuine, valid payment
function isValidTransportPayment(p) {
  if (!p || typeof p !== 'object' || p.reversed) return false;
  // Must have a valid non-empty receipt number
  if (!p.receiptNo || typeof p.receiptNo !== 'string' || !p.receiptNo.trim()) return false;
  // Disallow auto-generated fake TR-REC-* receipts that lack allocations and amountReceived
  if (/^TR-REC-\d+$/i.test(p.receiptNo) && (p.amountReceived === undefined || !Array.isArray(p.allocations))) {
    return false;
  }
  // Must have a valid positive numeric amount received
  const amt = (p.amountReceived !== undefined) ? Number(p.amountReceived) : Number(p.amount);
  if (isNaN(amt) || !isFinite(amt) || amt <= 0) return false;
  // Must have a valid student reference
  if (!p.studentId && !p.admNo) return false;
  return true;
}

// Safely remove any verified fake / invalid transport receipts from DB, while strictly preserving all genuine payments
function sanitizeTransportDatabase(db) {
  if (!db || !db.transport || !Array.isArray(db.transport.payments)) return false;
  const initialLen = db.transport.payments.length;
  if (initialLen === 0) return false;

  const cleaned = db.transport.payments.filter(p => isValidTransportPayment(p));
  if (cleaned.length !== initialLen) {
    const removedCount = initialLen - cleaned.length;
    db.transport.payments = cleaned;
    console.info(`[Transport Audit] Safely cleaned ${removedCount} invalid/fake transport receipt(s). Preserved ${cleaned.length} genuine record(s).`);
    return true;
  }
  return false;
}

// Safe numeric helper preventing NaN/undefined propagation in financial calculations
function safeNum(val, fallback = 0) {
  const n = Number(val);
  return (isNaN(n) || !isFinite(n)) ? fallback : n;
}

// Safe currency formatter preventing ₹NaN / ₹undefined in user interface
function safeCurrency(val) {
  const n = safeNum(val, 0);
  return '₹ ' + n.toLocaleString('en-IN');
}

let isSavingInProgress = false;
let pendingSaveQueued = false;
let lastSaveError = '';

function saveDB(now = false) {
  invalidatePerformanceIndices();
  if (isDataCorrupted) {
    console.error('Save aborted: Database is in corrupted/emergency recovery state.');
    setSS('recovery');
    return Promise.resolve(false);
  }
  setSS('saving');
  if (svT) clearTimeout(svT);
  const go = async () => {
    if (isSavingInProgress) {
      pendingSaveQueued = true;
      return true;
    }
    isSavingInProgress = true;
    let ok = false;
    try {
      if (isEl) {
        const res = await window.electronAPI.saveData(DB);
        ok = !!(res && res.success);
        if (!ok) {
          lastSaveError = (res && res.error) || 'Save rejected by persistence layer';
        } else {
          lastSaveError = '';
        }
      } else {
        try {
          localStorage.setItem('mdc', JSON.stringify(DB));
          ok = true;
          lastSaveError = '';
        } catch(e) {
          ok = false;
          lastSaveError = e.message;
        }
      }
      if (ok) {
        setSS('saved');
      } else {
        setSS('error');
        toast('Failed to save data: ' + (lastSaveError || 'Disk write error'), 'error');
      }
      return ok;
    } finally {
      isSavingInProgress = false;
      if (pendingSaveQueued) {
        pendingSaveQueued = false;
        saveDB(true);
      }
    }
  };
  if (now) return go();
  else {
    svT = setTimeout(go, 800);
    return Promise.resolve(true);
  }
}

function setSS(s) {
  const d = document.getElementById('sdot'), l = document.getElementById('sstxt');
  if (!d || !l) return;
  if (s === 'saving') {
    d.style.background = '#f39c12';
    l.textContent = 'Saving...';
  } else if (s === 'error') {
    d.style.background = '#e74c3c';
    l.textContent = lastSaveError ? ('Save Error: ' + lastSaveError) : 'Save Error!';
  } else if (s === 'recovery') {
    d.style.background = '#e67e22';
    l.textContent = 'Recovery Mode (Auto-save Paused)';
  } else {
    d.style.background = '#2ecc71';
    l.textContent = 'All saved ✓';
  }
}

function logActivity(actionType, description) {
  if (!DB.history) DB.history = [];
  const entry = {
    id: 'act_' + Date.now() + '_' + Math.floor(Math.random()*1000),
    timestamp: new Date().toISOString(),
    actionType,
    description
  };
  DB.history.unshift(entry);
  if (DB.history.length > 500) DB.history = DB.history.slice(0, 500);
}

function toast(msg, type = 'success') {
  const w = document.getElementById('tw2');
  if (!w) return;
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.innerHTML = (type === 'success' ? '✓' : type === 'error' ? '✕' : '⚠') + ' ' + msg;
  w.appendChild(t);
  setTimeout(() => {
    t.style.opacity = '0';
    t.style.transition = 'opacity 0.4s';
    setTimeout(() => t.remove(), 400);
  }, 3200);
}

// ============================================================
// BRANDING & NAVIGATION
// ============================================================
function applyBranding() {
  const s = DB.settings || {};
  const sName = s.schoolName || 'School Management System';
  const sAddr = s.schoolAddr || '';
  const sPhone = s.schoolPhone || '';
  const curSess = s.currentSession || '2026–27';

  const appBrand = 'SHIKSHA – School Management Software';
  const fullTitle = sName ? `${sName} — SHIKSHA – School Management Software` : appBrand;
  document.title = fullTitle;
  const hTitle = document.getElementById('htmlAppTitle');
  if (hTitle) hTitle.textContent = fullTitle;

  const sbName = document.getElementById('sbSchoolName');
  if (sbName) sbName.textContent = sName;
  const sbAddr = document.getElementById('sbSchoolAddr');
  if (sbAddr) sbAddr.textContent = sAddr || sPhone;

  const topSess = document.getElementById('topSessionBdg');
  if (topSess) topSess.textContent = 'Session ' + curSess;

  const topHead = document.getElementById('topSchoolHead');
  if (topHead) topHead.textContent = s.principalName ? 'Principal: ' + s.principalName : sName;

  const logoImg = document.getElementById('sbLogoImg');
  const logoFb = document.getElementById('logofb');
  const customLogo = (s.schoolLogo && s.schoolLogo !== 'logo.png') ? s.schoolLogo : '';
  if (logoImg) {
    logoImg.src = customLogo || 'assets/default-school-logo.svg';
    logoImg.style.display = 'block';
    if (logoFb) logoFb.style.display = 'none';
  }
  const trLogo = document.getElementById('tr_rcpt_logo_img');
  if (trLogo) {
    trLogo.src = customLogo || 'assets/default-school-logo.svg';
  }
  const trSchool = document.getElementById('tr_rcpt_school_name');
  if (trSchool) {
    trSchool.textContent = (sName || 'School Management System').toUpperCase();
  }
}

// ============================================================
// DEDICATED MISSING DATABASE RECOVERY ENGINE
// ============================================================
function showMissingDatabaseRecoveryScreen(backupsList, hasValid) {
  const container = document.getElementById('recoveryBackupsListContainer');
  if (!container) return;

  if (!backupsList || backupsList.length === 0) {
    container.innerHTML = `
      <div style="background:#fff3cd;border:1px solid #ffeeba;padding:14px;border-radius:8px;color:#856404;font-size:13px">
        No backups were found in the <code>backups/</code> folder. Please place a valid backup or database file in <code>Documents/SHIKSHA/</code> or use the browse option below.
      </div>`;
    openM('modalDatabaseRecovery');
    return;
  }

  let html = `
    <div style="font-size:12.5px;font-weight:600;color:var(--txt);margin-bottom:4px">
      Available Backups in <code>Documents/SHIKSHA/backups/</code> (${backupsList.length}):
    </div>
    <div style="display:flex;flex-direction:column;gap:8px;max-height:280px;overflow-y:auto;padding-right:4px">`;

  backupsList.forEach((b) => {
    const isObj = (typeof b === 'object' && b !== null);
    const bName = isObj ? b.name : b;
    const bDate = isObj && b.dateFormatted ? b.dateFormatted : (bName.replace('backup_', '').replace('.json', '').replace(/_/g, ' '));
    const bSize = isObj && b.sizeFormatted ? b.sizeFormatted : '';
    const bValid = isObj ? b.isValid : true;
    const bStudents = isObj && b.studentCount !== undefined ? b.studentCount : null;
    const bSchool = isObj && b.schoolName ? b.schoolName : '';

    html += `
      <div style="border:1px solid ${bValid ? '#cbd5e1' : '#fca5a5'};background:${bValid ? '#f8fafc' : '#fff1f2'};border-radius:8px;padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px">
        <div style="flex:1;min-width:0">
          <div style="font-weight:600;font-size:13px;color:#1e293b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${bName}">
            📄 ${bName}
          </div>
          <div style="font-size:11.5px;color:#64748b;margin-top:2px;display:flex;gap:10px;flex-wrap:wrap">
            <span>🕒 ${bDate}</span>
            ${bSize ? `<span>💾 ${bSize}</span>` : ''}
            ${bStudents !== null ? `<span>👥 ${bStudents} Students</span>` : ''}
            ${bSchool ? `<span>🏫 ${bSchool}</span>` : ''}
          </div>
          <div style="margin-top:4px">
            ${bValid 
              ? `<span style="display:inline-block;background:#dcfce7;color:#15803d;font-size:10.5px;font-weight:600;padding:1px 6px;border-radius:4px">✓ Valid School Data</span>`
              : `<span style="display:inline-block;background:#fee2e2;color:#b91c1c;font-size:10.5px;font-weight:600;padding:1px 6px;border-radius:4px">✗ Invalid / Corrupted Payload</span>`}
          </div>
        </div>
        <div>
          ${bValid 
            ? `<button class="btn bp bsm" onclick="confirmAndRestoreBackup('${bName}')">Restore This Backup</button>`
            : `<button class="btn bo bsm" disabled style="opacity:0.5;cursor:not-allowed">Unusable</button>`}
        </div>
      </div>`;
  });

  html += `</div>`;

  if (!hasValid) {
    html += `
      <div style="background:#fef2f2;border:1px solid #fecaca;padding:12px 14px;border-radius:8px;color:#991b1b;font-size:12.5px;margin-top:8px">
        ⚠️ <strong>Notice:</strong> Backups were detected, but none passed structural schema validation. Auto-save remains disabled and a blank database will <strong>not</strong> be created automatically. Please inspect your backups folder or restore from an external verified file.
      </div>`;
  }

  container.innerHTML = html;
  openM('modalDatabaseRecovery');
}

async function confirmAndRestoreBackup(backupName) {
  if (!confirm(`RESTORE CONFIRMATION:\n\nAre you sure you want to restore from backup:\n"${backupName}"?\n\nThis will safely recreate your primary database (school_data.json) and resume normal operations.`)) {
    return;
  }

  if (!isEl || !window.electronAPI || !window.electronAPI.restoreSpecificBackup) {
    toast('Restore operation not supported in this environment', 'error');
    return;
  }

  const res = await window.electronAPI.restoreSpecificBackup(backupName);
  if (!res || !res.success) {
    alert('RESTORATION FAILED:\n\n' + ((res && res.error) || 'Unknown error occurred while restoring backup.'));
    return;
  }

  isDataCorrupted = false;
  closeM('modalDatabaseRecovery');
  migrateExistingData(res.data);
  ensureDefaultState();
  applyBranding();
  renderDB();
  setSS('saved');
  logActivity('Backup Restored', `Restored school database from automatic backup: ${backupName}`);
  toast('Database successfully restored! All features are now active.', 'success', 6000);

  const p = await window.electronAPI.getDataPath();
  const e = document.getElementById('dpInfo');
  if (e) e.textContent = 'Data File: ' + p;
}

let curActivePage = null;
function showPage(id, btn) {
  if (curActivePage === id && id !== 'dashboard' && id !== 'students' && id !== 'addstudent') {
    return;
  }
  curActivePage = id;
  document.querySelectorAll('.page').forEach(p => {
    p.classList.remove('active');
    p.style.display = 'none';
  });
  const target = document.getElementById('page-' + id);
  if (target) {
    target.classList.add('active');
    target.style.display = (id === 'dashboard' || id === 'addstudent') ? 'flex' : 'block';
  }

  const ca = document.querySelector('.ca');
  if (ca) {
    ca.style.overflowX = 'hidden';
    if (id === 'dashboard') {
      ca.style.overflowY = 'hidden';
      ca.style.padding = '4px 14px';
      document.body.classList.add('is-dashboard');
    } else if (id === 'financial-reports') {
      ca.style.overflowY = 'auto';
      ca.style.padding = '8px 16px';
      document.body.classList.remove('is-dashboard');
      document.body.classList.add('is-financial-reports');
    } else {
      ca.style.overflowY = 'auto';
      ca.style.padding = '16px 22px';
      document.body.classList.remove('is-dashboard');
    }
  }

  const topbar = document.querySelector('.topbar');
  if (topbar) {
    topbar.style.display = (id === 'financial-reports') ? 'none' : 'flex';
  }

  document.querySelectorAll('.nb').forEach(b => b.classList.remove('active'));
  if (btn) {
    btn.classList.add('active');
  } else {
    const matchBtn = Array.from(document.querySelectorAll('.nb')).find(b => {
      const oc = b.getAttribute('onclick') || '';
      return oc.includes("'" + id + "'") || (id === 'addstudent' && oc.includes('openAddStudent'));
    });
    if (matchBtn) matchBtn.classList.add('active');
  }

  const titles = {
    dashboard: 'Dashboard',
    students: 'Student Management',
    addstudent: 'Add / Edit Student',
    classes: 'Class & Section Management',
    sessions: 'Academic Sessions & Promotion',
    feestructure: 'Class-wise Fee Structures',
    fees: 'Fee Collection & Ledgers',
    reminder: 'Fee Due Reminders',
    transport: 'Transport Fees',
    expenses: 'Expense Management',
    'financial-reports': 'Financial & Collection Reports',
    reports: 'Data Exports & Backup',
    history: 'Activity History & Audit Log',
    settings: 'Application Settings',
    support: 'Developer Support & Updates'
  };
  const tEl = document.getElementById('pgTitle');
  if (tEl) {
    if (id === 'settings') {
      tEl.innerHTML = `
        <div style="display:flex;align-items:center;gap:12px;">
          <div style="width:36px;height:36px;border-radius:50%;background:rgba(121,57,214,0.1);display:flex;align-items:center;justify-content:center;color:#7939D6;flex-shrink:0;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
            </svg>
          </div>
          <div>
            <div style="font-size:16px;font-weight:800;color:var(--txt,#17152D);line-height:1.2;">Application Settings</div>
            <div style="font-size:11.5px;font-weight:400;color:var(--txt2,#64748B);margin-top:2px;">Manage school information, academic preferences and application access.</div>
          </div>
        </div>
      `;
    } else {
      tEl.textContent = titles[id] || id;
    }
  }

  if (id === 'dashboard') renderDB();
  else if (id === 'students') renderSt();
  else if (id === 'addstudent') {
    fillDDs();
    if (!document.getElementById('s_eid')?.value) {
      resetForm();
    }
  }
  else if (id === 'classes') renderClasses();
  else if (id === 'sessions') renderSessions();
  else if (id === 'feestructure') renderFeeStructures();
  else if (id === 'fees') {
    fillDDs();
    autoSetCurrentMonth('fe_mo', 'fe_yr', true);
    // Default summary month selector to current live month if valid in active session
    const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
    const [startY, endY] = parseSessionYears(curSess);
    const now = new Date();
    const liveMo = SYS_MONTHS[now.getMonth()];
    const liveYr = now.getFullYear();
    const liveKey = `${liveMo}_${liveYr}`;
    const validSessionKeys = MONTHS_LIST.map((mo, idx) => `${mo}_${idx < 9 ? startY : endY}`);
    if (!curSummaryMonthKey || !validSessionKeys.includes(curSummaryMonthKey)) {
      curSummaryMonthKey = validSessionKeys.includes(liveKey) ? liveKey : validSessionKeys[0];
    }
    renderMonthWiseSummary();
    renderFeD();
  }
  else if (id === 'reminder') {
    fillRmSessions();
    fillRmClasses();
    autoSetCurrentMonth('rm_mo', 'rm_yr');
    loadReminders();
  }
  else if (id === 'transport') {
    initTransportPage();
  }
  else if (id === 'financial-reports') {
    renderFinancialReportsPage();
  }
  else if (id === 'history') renderHistory();
  else if (id === 'settings') loadSettingsForm();
}

function autoSetCurrentMonth(moId, yrId, forceLive = false) {
  const now = new Date();
  const curMo = SYS_MONTHS[now.getMonth()];
  const mEl = document.getElementById(moId);
  const yEl = document.getElementById(yrId);
  if (mEl && (forceLive || !mEl.value)) mEl.value = curMo;
  if (yEl && (forceLive || !yEl.value)) yEl.value = now.getFullYear();
}

function openM(id) {
  const el = document.getElementById(id);
  if (el) {
    el.style.display = '';
    el.classList.remove('closing');
    el.classList.add('show');
    if (typeof updateModalBackdropState === 'function') updateModalBackdropState();
  }
}
function closeM(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('show');
  el.classList.add('closing');
  setTimeout(() => {
    el.classList.remove('closing');
    if (typeof updateModalBackdropState === 'function') updateModalBackdropState();
  }, 180);
  if (typeof updateModalBackdropState === 'function') updateModalBackdropState();
}

function updateModalBackdropState() {
  const anyOpen = document.querySelector('.mo.show, .mo.closing, .m.show, .m.closing');
  if (anyOpen) {
    document.body.classList.add('has-modal-active');
  } else {
    document.body.classList.remove('has-modal-active');
  }
}

function clL(c) {
  return c === 'NC' ? 'Nursery (NC)' : (c === 'LKG' || c === 'UKG') ? c : 'Class ' + c;
}

// Helper: Extract highest previously issued numeric receipt number across all payments & fees
function getMaxIssuedReceiptNumber() {
  let maxIssued = 0;
  const scan = (rNo) => {
    if (!rNo || typeof rNo !== 'string') return;
    const m = rNo.trim().match(/(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!isNaN(n) && n > maxIssued) maxIssued = n;
    }
  };
  if (DB && Array.isArray(DB.payments)) {
    DB.payments.forEach(p => scan(p.receiptNo));
  }
  if (DB && DB.fees && typeof DB.fees === 'object') {
    Object.values(DB.fees).forEach(arr => {
      if (Array.isArray(arr)) arr.forEach(f => scan(f.receiptNo));
    });
  }
  return maxIssued;
}

function getNextReceiptNumber() {
  const prefix = (DB.settings && DB.settings.receiptPrefix) ? DB.settings.receiptPrefix : 'REC-';
  const curSess = (DB.settings && DB.settings.currentSession) ? DB.settings.currentSession.replace(/[^a-zA-Z0-9]/g, '') : '202627';

  // Safeguard 1: Collect existing receipts set to prevent collisions across legacy & modern formats
  const existingSet = new Set();
  if (DB && Array.isArray(DB.payments)) {
    DB.payments.forEach(p => { if (p.receiptNo) existingSet.add(String(p.receiptNo).trim()); });
  }
  if (DB && DB.fees && typeof DB.fees === 'object') {
    Object.values(DB.fees).forEach(arr => {
      if (Array.isArray(arr)) arr.forEach(f => { if (f.receiptNo) existingSet.add(String(f.receiptNo).trim()); });
    });
  }
  if (DB && DB.transport && Array.isArray(DB.transport.payments)) {
    DB.transport.payments.forEach(p => { if (p.receiptNo) existingSet.add(String(p.receiptNo).trim()); });
  }

  // Safeguard 2: Guarantee sequence strictly surpasses highest issued receipt in database
  const maxIssued = getMaxIssuedReceiptNumber();
  const configured = parseInt(DB.nextReceiptSeq, 10);
  let startSeq = 1;
  if (maxIssued === 0) {
    startSeq = (configured && configured > 0) ? configured : 1;
  } else {
    startSeq = (configured && configured > maxIssued) ? configured : (maxIssued + 1);
  }

  // Safeguard 3: Step forward if collision candidate exists
  let seq = startSeq;
  let candidate = `${prefix}${curSess}-${String(seq).padStart(4, '0')}`;
  while (existingSet.has(candidate) || existingSet.has(`${prefix}${seq}`)) {
    seq++;
    candidate = `${prefix}${curSess}-${String(seq).padStart(4, '0')}`;
  }

  DB.nextReceiptSeq = seq + 1;
  return candidate;
}

function fillDDs() {
  ['fCls', 's_cl', 'fe_cl', 'prm_from_cls'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const cur = el.value;
    const isFilter = (id === 'fCls' || id === 'fe_cl' || id === 'prm_from_cls');
    let opts = isFilter ? '<option value="">All Classes</option>' : '<option value="">Select Class</option>';
    CLASSES.forEach(c => {
      opts += `<option value="${c}">${clL(c)}</option>`;
    });
    el.innerHTML = opts;
    if (cur) el.value = cur;
  });

  // Sessions dropdowns
  ['set_cur_session'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const cur = el.value || (DB.settings && DB.settings.currentSession);
    let opts = '';
    (DB.sessions || []).forEach(sess => {
      opts += `<option value="${sess.name}"${sess.name === cur ? ' selected' : ''}>${sess.name}</option>`;
    });
    el.innerHTML = opts;
  });
  if (typeof renderSessionDropdownOptions === 'function') {
    renderSessionDropdownOptions();
  }
}

// ============================================================
// 1. DASHBOARD
// ============================================================
function onDashboardPeriodChange() {
  const modeSel = document.getElementById('db_period_mode');
  const customWrap = document.getElementById('db_custom_month_wrap');
  if (modeSel && customWrap) {
    customWrap.style.display = (modeSel.value === 'custom_month' || modeSel.value === 'select_month') ? 'flex' : 'none';
  }
  renderDB();
}

function getDashboardFinancialMetrics(periodMode = 'current_month', targetMonth = null, targetYear = null, targetSession = null) {
  ensurePerformanceIndices();
  const curSess = targetSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const today = new Date();
  const curMo = SYS_MONTHS[today.getMonth()] || 'October';
  const curYr = today.getFullYear();
  const tMo = targetMonth || curMo;
  const tYr = targetYear || curYr;

  const cacheKey = `${periodMode}_${tMo}_${tYr}_${curSess}`;
  if (_dashboardMetricsCache && _dashboardMetricsCache.key === cacheKey && !_indicesDirty) {
    return _dashboardMetricsCache.metrics;
  }

  let label = '';
  let badgeText = '';

  const isSelectMonth = (periodMode === 'custom_month' || periodMode === 'select_month');

  if (periodMode === 'full_session') {
    label = 'Full Session';
    badgeText = `🏫 Full Academic Session (${curSess})`;
  } else if (isSelectMonth) {
    label = `${tMo} ${tYr}`;
    badgeText = `📅 Selected Month: ${tMo} ${tYr}`;
  } else {
    label = `${curMo} ${curYr}`;
    badgeText = `📅 Current Month: ${curMo} ${curYr}`;
  }

  // 1. Fee Collected (attribute to periods and only valid non-reversed receipts)
  const validTransactions = getValidPaymentTransactions();
  let collectedAmt = 0;

  validTransactions.forEach(tx => {
    if (periodMode === 'full_session') {
      // Sum allocations for current academic session
      if (Array.isArray(tx.items) && tx.items.length > 0) {
        tx.items.forEach(it => {
          if (it.feeKey === 'arrears' || it.type === 'Previous Arrears' || isFeeInAcademicSession(it.month, it.year || tYr, curSess)) {
            collectedAmt += (Number(it.paidAmount !== undefined ? it.paidAmount : (it.baseAmount !== undefined ? it.baseAmount : it.amount)) || 0);
          }
        });
      } else {
        if (!tx.session || tx.session === curSess) {
          collectedAmt += Number(tx.amount) || 0;
        }
      }
    } else {
      // Specific month (current_month or select_month / custom_month)
      const targetM = isSelectMonth ? tMo : curMo;
      const targetY = isSelectMonth ? tYr : curYr;

      if (Array.isArray(tx.items) && tx.items.length > 0) {
        tx.items.forEach(it => {
          if (it.month === targetM && (Number(it.year) === Number(targetY) || !it.year)) {
            collectedAmt += (Number(it.paidAmount !== undefined ? it.paidAmount : (it.baseAmount !== undefined ? it.baseAmount : it.amount)) || 0);
          }
        });
      } else {
        if (tx.period && tx.period.includes(targetM)) {
          collectedAmt += Number(tx.amount) || 0;
        }
      }
    }
  });

  // 2. Fee Pending (calculated from active students only via unified getPendingFeesDueList)
  let pendingRows = [];
  if (periodMode === 'full_session') {
    pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  } else {
    const targetM = isSelectMonth ? tMo : curMo;
    const targetY = isSelectMonth ? tYr : curYr;
    pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'current', month: targetM, year: targetY });
  }

  const pendingAmt = pendingRows.reduce((sum, r) => sum + r.amount, 0);
  const totalExpected = collectedAmt + pendingAmt;
  const collectionRate = totalExpected > 0
    ? Math.min(100, Math.round((collectedAmt / totalExpected) * 100))
    : (collectedAmt > 0 ? 100 : 0);

  const res = {
    periodMode,
    label,
    badgeText,
    collectedAmt,
    pendingAmt,
    totalExpected,
    collectionRate,
    curSess
  };
  _dashboardMetricsCache = { key: cacheKey, metrics: res };
  return res;
}

function renderDB() {
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const activeStudents = getActiveStudents(curSess);

  document.getElementById('dt').textContent = activeStudents.length;
  document.getElementById('db').textContent = activeStudents.filter(s => s.gender === 'Male').length;
  document.getElementById('dg').textContent = activeStudents.filter(s => s.gender === 'Female').length;

  const modeSel = document.getElementById('db_period_mode');
  const periodMode = modeSel ? modeSel.value : 'current_month';
  const customMoSel = document.getElementById('db_mo');
  const customYrInp = document.getElementById('db_yr');
  const today = new Date();
  const curMo = SYS_MONTHS[today.getMonth()] || 'October';
  const curYr = today.getFullYear();
  const isSelectMonth = (periodMode === 'custom_month' || periodMode === 'select_month');
  const targetMo = isSelectMonth ? (customMoSel?.value || curMo) : curMo;
  const targetYr = isSelectMonth ? (parseInt(customYrInp?.value) || curYr) : curYr;

  const metrics = getDashboardFinancialMetrics(periodMode, targetMo, targetYr, curSess);

  const dcEl = document.getElementById('dc');
  if (dcEl) dcEl.textContent = '₹' + metrics.collectedAmt.toLocaleString('en-IN');
  const ddEl = document.getElementById('dd');
  if (ddEl) ddEl.textContent = '₹' + metrics.pendingAmt.toLocaleString('en-IN');

  const incEl = document.getElementById('db-inc');
  if (incEl) incEl.textContent = '₹' + metrics.collectedAmt.toLocaleString('en-IN');
  const expEl = document.getElementById('db-exp');
  if (expEl) expEl.textContent = '₹' + metrics.totalExpected.toLocaleString('en-IN');
  const outEl = document.getElementById('db-out');
  if (outEl) outEl.textContent = '₹' + metrics.pendingAmt.toLocaleString('en-IN');

  const rateEl = document.getElementById('db-rate');
  if (rateEl) {
    rateEl.textContent = metrics.collectionRate + '%';
    rateEl.style.color = metrics.collectionRate >= 80 ? 'var(--grn)' : metrics.collectionRate >= 50 ? 'var(--ylw)' : 'var(--red)';
  }

  const dcLbl = document.getElementById('dc_lbl');
  if (dcLbl) {
    dcLbl.textContent = `(${metrics.label})`;
    dcLbl.title = `Fee Collected (${metrics.label} - Session ${curSess}) — Click to view collected payments ledger`;
  }
  const ddLbl = document.getElementById('dd_lbl');
  if (ddLbl) {
    ddLbl.textContent = `(${metrics.label})`;
    ddLbl.title = `Fee Pending (${metrics.label} - Session ${curSess}) — Click to view pending fee dues report`;
  }
  const expLbl = document.getElementById('db-exp-lbl');
  if (expLbl) {
    expLbl.textContent = `(${metrics.label})`;
    expLbl.title = `Total Expected (${metrics.label} - Session ${curSess})`;
  }
  const rateLbl = document.getElementById('db-rate-lbl');
  if (rateLbl) {
    rateLbl.textContent = `(${metrics.label})`;
    rateLbl.title = `Collection Rate (${metrics.label} - Session ${curSess})`;
  }
  const qaSess = document.getElementById('qaSessVal');
  if (qaSess) qaSess.textContent = 'Session ' + curSess;
  const badgeEl = document.getElementById('db_period_badge');
  if (badgeEl) badgeEl.textContent = metrics.badgeText;

  const sessEl = document.getElementById('db-sess');
  if (sessEl) sessEl.textContent = curSess;

  // Class-wise enrollment bar chart (NC to 12)
  const cnt = {};
  activeStudents.forEach(s => { cnt[s.cls] = (cnt[s.cls] || 0) + 1; });
  const maxEnroll = Math.max(...CLASSES.map(c => cnt[c] || 0), 1);
  const clsChartEl = document.getElementById('clsChart');
  if (clsChartEl) {
    clsChartEl.innerHTML = CLASSES.map(c => {
      const n = cnt[c] || 0;
      const pct = Math.round((n / maxEnroll) * 100);
      return `
        <div class="cbw">
          <div style="width:75px;font-size:11.5px;color:var(--txt2);text-align:right">${clL(c)}</div>
          <div class="cbb"><div class="cbf" style="width:${pct}%"></div></div>
          <div style="width:26px;font-size:12px;font-weight:600">${n}</div>
        </div>`;
    }).join('');
  }

  // Monthly revenue chart (April to March) - single pass O(K) aggregation cached
  let revByMonth = _monthlyRevenueCache;
  if (!revByMonth || _indicesDirty) {
    revByMonth = {};
    MONTHS_LIST.forEach(m => { revByMonth[m] = 0; });
    if (DB.fees && typeof DB.fees === 'object') {
      Object.entries(DB.fees).forEach(([key, arr]) => {
        if (!Array.isArray(arr)) return;
        const parts = key.split('_');
        const mo = parts[1];
        if (revByMonth[mo] !== undefined) {
          arr.forEach(f => {
            if (f.paid && f.enabled !== false) revByMonth[mo] += (Number(f.amount) || 0);
          });
        }
      });
    }
    _monthlyRevenueCache = revByMonth;
  }
  const revData = MONTHS_LIST.map(mo => ({
    mo: mo.substring(0, 3),
    fullMo: mo,
    amt: revByMonth[mo] || 0
  }));

  const maxRev = Math.max(...revData.map(r => r.amt), 1);
  const revEl = document.getElementById('revenueChart');
  if (revEl) {
    if (revData.every(r => r.amt === 0)) {
      revEl.innerHTML = '<div class="empty" style="padding:40px 0">No fee collections recorded yet in this session</div>';
    } else {
      revEl.innerHTML = `
        <div style="display:flex;align-items:flex-end;gap:8px;height:165px;padding:8px 6px 0 6px">
          ${revData.map(r => {
            const h = Math.max(Math.round((r.amt / maxRev) * 135), 4);
            const active = r.amt > 0;
            return `
              <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:4px">
                <div style="font-size:9.5px;color:var(--txt2);font-weight:600">${active ? (r.amt >= 1000 ? '₹' + (r.amt/1000).toFixed(1) + 'k' : '₹' + r.amt) : ''}</div>
                <div style="width:100%;height:${h}px;background:${active ? 'var(--grn)' : 'var(--bdr)'};border-radius:4px 4px 0 0;transition:height 0.4s" title="${r.fullMo}: ₹${r.amt.toLocaleString('en-IN')}"></div>
                <div style="font-size:10px;color:var(--txt2);font-weight:600">${r.mo}</div>
              </div>`;
          }).join('')}
        </div>`;
    }
  }

  // Top 10 Defaulters: calculate session-to-date total dues using indexed lookups & cache
  ensurePerformanceIndices();
  let defMap = {};
  if (_top10DefaultersCache && !_indicesDirty) {
    defMap = _top10DefaultersCache;
  } else {
    const sessionDues = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
    sessionDues.forEach(d => {
      if (!defMap[d.studentId]) {
        const st = _idxStudentById.get(d.studentId);
        if (st && st.status !== 'Inactive' && st.status !== 'Left School' && st.status !== 'Alumni') {
          defMap[d.studentId] = { student: st, due: 0 };
        }
      }
      if (defMap[d.studentId]) {
        defMap[d.studentId].due += d.amount;
      }
    });
    _top10DefaultersCache = defMap;
  }

  // Cached full sorted list of fee defaulters for current session
  cachedTopDefaulters = Object.values(defMap).filter(d => d.due > 0).sort((a, b) => b.due - a.due);

  // Main Dashboard displays only Top 3 Fee Defaulters to prevent clutter and clipping
  const top3 = cachedTopDefaulters.slice(0, 3);
  const defEl = document.getElementById('defaultersList');
  if (defEl) {
    if (!top3.length) {
      defEl.innerHTML = '<div class="empty" style="color:var(--grn);padding:24px 0;font-size:12px;font-weight:600">✓ No outstanding fee defaulters recorded!</div>';
    } else {
      defEl.innerHTML = top3.map((d, i) => {
        const rank = i + 1;
        const rankClass = rank === 1 ? 'rank-1' : (rank === 2 ? 'rank-2' : 'rank-3');
        const phone = d.student.phone ? `| ${d.student.phone}` : (d.student.admno ? `| Adm: ${d.student.admno}` : '');
        return `
          <div class="def-item">
            <div class="def-item-left">
              <span class="def-badge ${rankClass}">${rank}</span>
              <div class="def-meta">
                <div class="def-name">${escapeHtml(d.student.name)}</div>
                <div class="def-sub">${clL(d.student.cls)} ${d.student.section || 'A'} ${phone}</div>
              </div>
            </div>
            <span class="def-due">₹${d.due.toLocaleString('en-IN')}</span>
          </div>`;
      }).join('');
    }
  }
}

// ============================================================
// TOP 10 FEE DEFAULTERS MODAL & WORKFLOW
// ============================================================
let cachedTopDefaulters = [];

function openTopDefaultersModal() {
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  
  // Re-verify defaulters if not already computed
  if (!cachedTopDefaulters || cachedTopDefaulters.length === 0) {
    const activeStudents = getActiveStudents();
    const sessionDues = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
    let defMap = {};
    sessionDues.forEach(d => {
      if (!defMap[d.studentId]) {
        const st = activeStudents.find(s => s.id === d.studentId);
        if (st) {
          defMap[d.studentId] = { student: st, due: 0 };
        }
      }
      if (defMap[d.studentId]) {
        defMap[d.studentId].due += d.amount;
      }
    });
    cachedTopDefaulters = Object.values(defMap).filter(d => d.due > 0).sort((a, b) => b.due - a.due);
  }

  // Update summary KPI bar in modal
  const sessEl = document.getElementById('def_kpi_session');
  if (sessEl) sessEl.textContent = `Session ${curSess}`;

  const countEl = document.getElementById('def_kpi_count');
  if (countEl) countEl.textContent = `${cachedTopDefaulters.length} Student${cachedTopDefaulters.length === 1 ? '' : 's'}`;

  const top10 = cachedTopDefaulters.slice(0, 10);
  const totalTop10Due = top10.reduce((acc, cur) => acc + cur.due, 0);
  const totalEl = document.getElementById('def_kpi_total');
  if (totalEl) totalEl.textContent = `₹${totalTop10Due.toLocaleString('en-IN')}`;

  // Reset search
  const searchInp = document.getElementById('def_search_input');
  if (searchInp) searchInp.value = '';
  const clearBtn = document.getElementById('def_search_clear');
  if (clearBtn) clearBtn.style.display = 'none';

  renderTopDefaultersTable('');
  openM('modalTopDefaulters');
}

function closeTopDefaultersModal() {
  closeM('modalTopDefaulters');
}

function renderTopDefaultersTable(filterText = '') {
  const tbody = document.getElementById('defModalTableBody');
  if (!tbody) return;

  const q = (filterText || '').trim().toLowerCase();
  let list = cachedTopDefaulters.slice(0, 10);

  if (q) {
    list = cachedTopDefaulters.filter(d => {
      const name = (d.student.name || '').toLowerCase();
      const adm = (d.student.admno || '').toLowerCase();
      const cls = (d.student.cls || '').toLowerCase();
      const fullCls = clL(d.student.cls).toLowerCase();
      const phone = (d.student.phone || '').toLowerCase();
      return name.includes(q) || adm.includes(q) || cls.includes(q) || fullCls.includes(q) || phone.includes(q);
    }).slice(0, 10);
  }

  const badgeEl = document.getElementById('def_filter_badge');
  if (badgeEl) {
    if (q) {
      badgeEl.textContent = `Matching: ${list.length} student${list.length === 1 ? '' : 's'}`;
    } else {
      badgeEl.textContent = `Showing Top ${Math.min(10, cachedTopDefaulters.length)} Defaulters`;
    }
  }

  if (!list.length) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:36px 12px;color:var(--txt2);font-weight:600">
          ${q ? 'No fee defaulters match the search criteria.' : '✓ No outstanding fee defaulters recorded for this session!'}
        </td>
      </tr>`;
    return;
  }

  tbody.innerHTML = list.map((d, idx) => {
    // Find original rank in cachedTopDefaulters
    const origRank = cachedTopDefaulters.findIndex(x => x.student.id === d.student.id) + 1;
    const rankClass = origRank === 1 ? 'rank-1' : (origRank === 2 ? 'rank-2' : (origRank === 3 ? 'rank-3' : 'rank-other'));
    const rowClass = origRank === 1 ? 'def-row-1' : (origRank === 2 ? 'def-row-2' : (origRank === 3 ? 'def-row-3' : ''));
    const phone = d.student.phone || '—';
    const adm = d.student.admno ? `Adm: ${d.student.admno}` : '';

    return `
      <tr class="${rowClass}">
        <td style="text-align:center">
          <span class="def-modal-rank ${rankClass}">${origRank}</span>
        </td>
        <td>
          <div style="font-weight:700;color:#11143A;font-size:12.5px">${escapeHtml(d.student.name)}</div>
          <div style="font-size:10.5px;color:#64749B">${escapeHtml(adm)}</div>
        </td>
        <td>
          <span style="font-weight:600;color:#11143A">${clL(d.student.cls)}</span>
          <span style="font-size:11px;color:#64749B">${d.student.section ? `(${d.student.section})` : ''}</span>
        </td>
        <td style="color:#11143A;font-weight:500">${escapeHtml(phone)}</td>
        <td style="text-align:right">
          <span style="font-weight:800;color:#DC2626;font-size:13.5px">₹${d.due.toLocaleString('en-IN')}</span>
        </td>
        <td style="text-align:center">
          <div style="display:inline-flex;gap:6px;justify-content:center">
            <button type="button" class="btn bo bsm def-btn-profile" data-action="profile" data-sid="${d.student.id}" onclick="viewDefaulterProfile(${d.student.id}, event)" style="padding:5px 10px;font-size:11.5px;cursor:pointer" title="View Student Profile">
              👤 Profile
            </button>
            <button type="button" class="btn bp bsm def-btn-collect" data-action="collect" data-sid="${d.student.id}" onclick="collectDefaulterFee(${d.student.id}, event)" style="padding:5px 10px;font-size:11.5px;cursor:pointer" title="Collect Fee">
              💳 Collect Fee
            </button>
          </div>
        </td>
      </tr>`;
  }).join('');
}

function onDefaultersSearchChange(val) {
  const clearBtn = document.getElementById('def_search_clear');
  if (clearBtn) clearBtn.style.display = val ? 'block' : 'none';
  renderTopDefaultersTable(val);
}

function clearDefaultersSearch() {
  const searchInp = document.getElementById('def_search_input');
  if (searchInp) {
    searchInp.value = '';
    searchInp.focus();
  }
  const clearBtn = document.getElementById('def_search_clear');
  if (clearBtn) clearBtn.style.display = 'none';
  renderTopDefaultersTable('');
}

function viewDefaulterProfile(studentId, event) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const sid = Number(studentId);
  const s = (DB.students || []).find(x => x.id === sid);
  if (!s) {
    toast('Student record not found', 'error');
    return;
  }

  // Elevate profM z-index so it clearly renders ON TOP of modalTopDefaulters
  const profM = document.getElementById('profM');
  if (profM) {
    profM.style.zIndex = '1100';
  }

  // Open the student profile modal directly
  viewProf(sid);
}

function collectDefaulterFee(studentId, event) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const sid = Number(studentId);
  const s = (DB.students || []).find(x => x.id === sid);
  if (!s) {
    toast('Student record not found', 'error');
    return;
  }

  // Ensure profM is closed so no stale profile is visible
  closeM('profM');

  // Close the Defaulters modal cleanly
  closeTopDefaultersModal();

  // Open the existing Fee Collection workflow for this exact student
  openFeeLedgerForStudent(sid);
}

// Layered Escape key listener for modals
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const profM = document.getElementById('profM');
    if (profM && profM.classList.contains('show')) {
      closeM('profM');
      return;
    }
    const defM = document.getElementById('modalTopDefaulters');
    if (defM && defM.classList.contains('show')) {
      closeTopDefaultersModal();
      return;
    }
    const openModals = Array.from(document.querySelectorAll('.mo.show, .m.show'));
    if (openModals.length > 0) {
      // Prioritize topmost stacked modal by z-index and DOM hierarchy
      let highestZ = -1;
      let topM = null;
      for (const m of openModals) {
        const z = parseInt(window.getComputedStyle(m).zIndex, 10) || 1000;
        if (z >= highestZ) {
          highestZ = z;
          topM = m;
        }
      }
      if (topM && topM.id) {
        closeM(topM.id);
      }
    }
  }
});


// Collected Details Modal & Multi-Filter Logic
function getValidPaymentTransactions() {
  if (!_indicesDirty && _cachedValidTransactions) {
    return _cachedValidTransactions;
  }
  ensurePerformanceIndices();
  const transactions = [];
  const handledReceipts = new Set();

  // 1. Primary source: DB.payments
  (DB.payments || []).forEach(p => {
    if (p.reversed === true || p.status === 'Void' || p.status === 'Reversed') return;

    const rNo = p.receiptNo || '–';
    if (rNo !== '–') handledReceipts.add(rNo);

    const s = _idxStudentById.get(p.studentId) || {};
    let items = Array.isArray(p.items) && p.items.length > 0 ? p.items : [];

    // Fallback if payment record does not have items array: recover from indexed fees
    if (items.length === 0 && rNo !== '–') {
      const stFees = _idxFeesByStudent.get(p.studentId) || [];
      stFees.forEach(({ key, arr }) => {
        const parts = key.split('_');
        const mo = parts[1], yr = parts[2];
        arr.forEach(f => {
          if (f.paid && f.receiptNo === rNo) {
            items.push({
              month: mo,
              year: parseInt(yr),
              type: f.type,
              baseAmount: Number(f.amount) || 0,
              paidAmount: Number(f.amount) || 0
            });
          }
        });
      });
    }

    const groupedAllocations = groupFeeItemsByPeriod(items);
    const summaryPeriod = getTransactionSummaryPeriod(p, groupedAllocations);

    const monthSet = new Set();
    items.forEach(it => { if (it.month) monthSet.add(it.month); });
    const periodText = (p.period || '') + ' ' + summaryPeriod;
    MONTHS_LIST.forEach(m => {
      if (periodText.includes(m)) monthSet.add(m);
    });

    transactions.push({
      receiptNo: rNo,
      studentId: p.studentId,
      studentName: p.studentName || s.name || 'Unknown Student',
      admno: p.admno || s.admno || '–',
      cls: p.cls || s.cls || '–',
      section: p.section || s.section || 'A',
      amount: Number(p.amount) || 0,
      mode: p.mode || 'Cash',
      date: p.date || '–',
      session: p.session || '',
      category: p.category || '',
      period: p.period || '',
      items: items,
      reversed: false,
      _summaryPeriod: summaryPeriod,
      _groupedAllocations: groupedAllocations,
      _monthSet: monthSet,
      _normCls: String(p.cls || s.cls || '').trim(),
      _normSession: String(p.session || '').trim(),
      _normMode: String(p.mode || 'Cash').trim()
    });
  });

  // 2. Fallback: Single pass O(K) over DB.fees for legacy paid fee items
  const feeReceiptMap = {};
  if (DB.fees && typeof DB.fees === 'object') {
    Object.entries(DB.fees).forEach(([key, arr]) => {
      if (!Array.isArray(arr)) return;
      const parts = key.split('_');
      const sid = parseInt(parts[0]);
      const mo = parts[1], yr = parts[2];
      const s = _idxStudentById.get(sid) || {};

      arr.filter(f => f.enabled !== false && f.paid).forEach(f => {
        const rNo = f.receiptNo || '–';
        if (rNo !== '–' && handledReceipts.has(rNo)) return;

        const grpKey = rNo !== '–' ? rNo : `NO_REC_${sid}_${f.date || 'nodate'}`;
        if (!feeReceiptMap[grpKey]) {
          feeReceiptMap[grpKey] = {
            receiptNo: rNo,
            studentId: sid,
            studentName: s.name || 'Student',
            admno: s.admno || '–',
            cls: s.cls || '–',
            section: s.section || 'A',
            amount: 0,
            mode: f.mode || 'Cash',
            date: f.date || '–',
            session: '',
            category: f.type,
            period: `${mo} ${yr}`,
            items: [],
            reversed: false
          };
        }
        const fAmt = (f.partialPaid !== undefined && f.partialPaid !== null)
          ? Number(f.partialPaid)
          : (f.paid ? Math.max(0, (Number(f.amount) || 0) - (Number(f.discount) || 0)) : 0);
        feeReceiptMap[grpKey].amount += fAmt;
        feeReceiptMap[grpKey].items.push({
          month: mo,
          year: parseInt(yr),
          type: f.type,
          baseAmount: Number(f.amount) || fAmt,
          paidAmount: fAmt
        });
      });
    });
  }

  Object.values(feeReceiptMap).forEach(synthTx => {
    const groupedAllocations = groupFeeItemsByPeriod(synthTx.items);
    const summaryPeriod = getTransactionSummaryPeriod(synthTx, groupedAllocations);
    const monthSet = new Set();
    synthTx.items.forEach(it => { if (it.month) monthSet.add(it.month); });
    const periodText = (synthTx.period || '') + ' ' + summaryPeriod;
    MONTHS_LIST.forEach(m => {
      if (periodText.includes(m)) monthSet.add(m);
    });

    synthTx._summaryPeriod = summaryPeriod;
    synthTx._groupedAllocations = groupedAllocations;
    synthTx._monthSet = monthSet;
    synthTx._normCls = String(synthTx.cls || '').trim();
    synthTx._normSession = String(synthTx.session || '').trim();
    synthTx._normMode = String(synthTx.mode || 'Cash').trim();

    transactions.push(synthTx);
  });

  // Sort chronologically descending
  transactions.sort((a, b) => {
    const da = a.date || '';
    const db = b.date || '';
    if (da !== db) return db.localeCompare(da);
    return (b.receiptNo || '').localeCompare(a.receiptNo || '');
  });

  _cachedValidTransactions = transactions;
  if (typeof window !== 'undefined') window._cachedValidTransactions = transactions;
  return transactions;
}

function initCollectedFilters() {
  const clsSel = document.getElementById('col_f_cls');
  if (clsSel && (!clsSel.options || clsSel.options.length <= 1)) {
    clsSel.innerHTML = '<option value="">All Classes</option>' + (CLASSES || []).map(c => `<option value="${c}">${clL(c)}</option>`).join('');
  }

  const sessSel = document.getElementById('col_f_sess');
  if (sessSel && (!sessSel.options || sessSel.options.length <= 1)) {
    const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
    const allSess = new Set();
    allSess.add(curSess);
    (DB.sessions || []).forEach(x => { if (x.name) allSess.add(x.name); });
    (DB.payments || []).forEach(p => { if (p.session) allSess.add(p.session); });

    let opts = `<option value="current">Current Session (${curSess})</option>`;
    opts += `<option value="all">All Sessions</option>`;
    Array.from(allSess).forEach(s => {
      if (s !== curSess) {
        opts += `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`;
      }
    });
    sessSel.innerHTML = opts;
    sessSel.value = 'current';
  }

  const modeSel = document.getElementById('col_f_mode');
  if (modeSel && !modeSel.value) modeSel.value = '';

  const datePresetSel = document.getElementById('col_f_date_preset');
  if (datePresetSel && !datePresetSel.value) datePresetSel.value = 'all';

  const moSel = document.getElementById('col_f_mo');
  if (moSel && !moSel.value) moSel.value = '';
}

function onCollectedDatePresetChange() {
  const preset = document.getElementById('col_f_date_preset')?.value || 'all';
  const customRow = document.getElementById('col_custom_date_row');
  if (customRow) {
    if (preset === 'custom') {
      customRow.style.display = 'flex';
    } else {
      customRow.style.display = 'none';
      const fromEl = document.getElementById('col_f_date_from');
      const toEl = document.getElementById('col_f_date_to');
      if (fromEl) fromEl.value = '';
      if (toEl) toEl.value = '';
    }
  }
  applyCollectedFilters();
}

function resetCollectedFilters() {
  const clsSel = document.getElementById('col_f_cls');
  if (clsSel) clsSel.value = '';

  const sessSel = document.getElementById('col_f_sess');
  if (sessSel) sessSel.value = 'current';

  const modeSel = document.getElementById('col_f_mode');
  if (modeSel) modeSel.value = '';

  const datePresetSel = document.getElementById('col_f_date_preset');
  if (datePresetSel) datePresetSel.value = 'all';

  const customRow = document.getElementById('col_custom_date_row');
  if (customRow) customRow.style.display = 'none';

  const fromEl = document.getElementById('col_f_date_from');
  if (fromEl) fromEl.value = '';

  const toEl = document.getElementById('col_f_date_to');
  if (toEl) toEl.value = '';

  const moSel = document.getElementById('col_f_mo');
  if (moSel) moSel.value = '';

  _colCurrentPage = 1;
  applyCollectedFilters();
}

function applyCollectedFilters() {
  const allTx = getValidPaymentTransactions();
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';

  const selCls = document.getElementById('col_f_cls')?.value || '';
  const selSess = document.getElementById('col_f_sess')?.value || 'current';
  const selMode = document.getElementById('col_f_mode')?.value || '';
  const selDatePreset = document.getElementById('col_f_date_preset')?.value || 'all';
  const selDateFrom = document.getElementById('col_f_date_from')?.value || '';
  const selDateTo = document.getElementById('col_f_date_to')?.value || '';
  const selMo = document.getElementById('col_f_mo')?.value || '';

  const today = new Date();
  const todayY = today.getFullYear();
  const todayM = String(today.getMonth() + 1).padStart(2, '0');
  const todayD = String(today.getDate()).padStart(2, '0');
  const todayStr = `${todayY}-${todayM}-${todayD}`;
  const thisMonthPrefix = `${todayY}-${todayM}`;

  const normCurSess = curSess.replace(/[-–]/g, '-');

  const filtered = allTx.filter(tx => {
    // 1. Class filter
    if (selCls && tx.cls !== selCls) return false;

    // 2. Session filter
    if (selSess === 'current') {
      const txSessNorm = (tx.session || '').replace(/[-–]/g, '-');
      if (txSessNorm) {
        if (txSessNorm !== normCurSess) return false;
      } else {
        // Fallback for unlabelled legacy sessions: check if date falls in session
        if (tx.date && tx.date !== '–') {
          const [sY, eY] = parseSessionYears(curSess);
          const txY = parseInt(tx.date.split('-')[0]);
          if (txY < sY || txY > eY) return false;
        }
      }
    } else if (selSess !== 'all' && selSess !== '') {
      const txSessNorm = (tx.session || '').replace(/[-–]/g, '-');
      const targetSessNorm = selSess.replace(/[-–]/g, '-');
      if (txSessNorm !== targetSessNorm) return false;
    }

    // 3. Payment Mode filter
    if (selMode) {
      const txMode = tx.mode || 'Cash';
      if (selMode === 'Online / UPI') {
        if (!txMode.includes('UPI') && !txMode.includes('Online')) return false;
      } else {
        if (txMode.toLowerCase() !== selMode.toLowerCase()) return false;
      }
    }

    // 4. Payment Date filter
    if (selDatePreset === 'today') {
      if (tx.date !== todayStr) return false;
    } else if (selDatePreset === 'this_month') {
      if (!tx.date || !tx.date.startsWith(thisMonthPrefix)) return false;
    } else if (selDatePreset === 'custom') {
      if (selDateFrom && tx.date < selDateFrom) return false;
      if (selDateTo && tx.date > selDateTo) return false;
    }

    // 5. Billing Month filter
    if (selMo) {
      if (!tx._monthSet || !tx._monthSet.has(selMo)) return false;
    }

    return true;
  });

  _cachedFilteredTransactions = filtered;
  if (typeof window !== 'undefined') window._cachedFilteredTransactions = filtered;
  _colCurrentPage = 1;
  renderCollectedTable();
}

function showCollectedDetail() {
  // 1. Open modal immediately for instant UI feedback
  openM('collectedM');

  // 2. Initialize filter controls
  initCollectedFilters();

  const body = document.getElementById('collectedBody');
  if (!body) return;

  // 3. If cached and valid, render immediately (<2ms)
  if (_cachedValidTransactions && !_indicesDirty) {
    applyCollectedFilters();
    return;
  }

  // 4. Otherwise show loading skeleton and prepare asynchronously
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:240px;color:var(--txt2);gap:12px">
      <div class="spin" style="width:32px;height:32px;border:3px solid var(--bdr);border-top-color:var(--grn);border-radius:50%"></div>
      <div style="font-size:13px;font-weight:600">Loading collection transactions...</div>
    </div>
  `;

  setTimeout(() => {
    applyCollectedFilters();
  }, 10);
}

function renderCollectedTable() {
  const body = document.getElementById('collectedBody');
  if (!body) return;

  const transactions = _cachedFilteredTransactions || [];
  const totalColl = transactions.reduce((a, r) => a + r.amount, 0);

  if (!transactions.length) {
    body.innerHTML = `
      <div style="background:var(--gl);border-radius:8px;padding:12px 16px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;border:1px solid #a9dfbf;flex-shrink:0">
        <div>
          <div style="font-size:11px;color:var(--grn);font-weight:600">Total Valid Fee Collections</div>
          <div style="font-size:22px;font-weight:700;color:var(--grn)">₹0</div>
        </div>
        <div style="text-align:right">
          <div style="font-size:12px;font-weight:700;color:var(--grn)">0 receipt transaction(s)</div>
          <div style="font-size:10.5px;color:var(--txt2)">Grouped by original payment receipt</div>
        </div>
      </div>
      <div class="empty" style="padding:48px 0;text-align:center;color:var(--txt2)">
        <div style="font-size:28px;margin-bottom:8px">🔍</div>
        <div style="font-size:14px;font-weight:600">No collection transactions match the selected filters.</div>
        <div style="font-size:12px;color:var(--txt3);margin-top:4px">Try adjusting or clicking '↺ Reset Filters' above.</div>
      </div>
    `;
    return;
  }

  const totalRows = transactions.length;
  const pageSize = _colPageSize || 50;
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
  if (_colCurrentPage > totalPages) _colCurrentPage = totalPages;
  if (_colCurrentPage < 1) _colCurrentPage = 1;
  const curPage = _colCurrentPage;

  const startIdx = (curPage - 1) * pageSize;
  const endIdx = Math.min(totalRows, startIdx + pageSize);
  const pageRows = transactions.slice(startIdx, endIdx);

  const rowsHtml = pageRows.map((tx, idx) => {
    const rowId = `${curPage}_${idx}_${tx.receiptNo ? tx.receiptNo.replace(/[^a-zA-Z0-9]/g, '_') : idx}`;
    const groupedAllocations = tx._groupedAllocations || groupFeeItemsByPeriod(tx.items);
    const summaryPeriod = tx._summaryPeriod || getTransactionSummaryPeriod(tx, groupedAllocations);

    let periodLinesHtml = '';
    if (groupedAllocations.length > 0) {
      periodLinesHtml = groupedAllocations.map(g => `
        <div style="margin-bottom:2px;font-size:11px;line-height:1.35">
          <span style="font-weight:600;color:var(--txt)">${escapeHtml(g.type)}:</span> <span style="color:var(--txt2);font-weight:500">${escapeHtml(g.period)}</span>
        </div>
      `).join('');
    } else {
      periodLinesHtml = `<div style="font-size:11.5px;line-height:1.4;font-weight:600;color:var(--txt)">${escapeHtml(summaryPeriod)}</div>`;
    }

    return `
      <tr style="border-bottom:1px solid var(--bdr)">
        <td style="padding:8px 12px"><strong style="color:var(--blu);font-family:monospace;font-size:12.5px">${escapeHtml(tx.receiptNo)}</strong></td>
        <td style="padding:8px 12px;word-break:break-word"><strong>${escapeHtml(tx.studentName)}</strong> <span class="chip cb2" style="font-size:10px;margin-left:4px">${escapeHtml(tx.admno)}</span></td>
        <td style="padding:8px 6px;text-align:center"><span class="chip cr" style="font-size:11px">${clL(tx.cls)}${tx.section ? ' (' + escapeHtml(tx.section) + ')' : ''}</span></td>
        <td style="padding:8px 12px;vertical-align:top">${periodLinesHtml}</td>
        <td style="padding:8px 8px;text-align:center;font-size:11.5px">${escapeHtml(tx.date || '–')}</td>
        <td style="padding:8px 8px;text-align:center"><span class="chip cg" style="font-size:11px">${escapeHtml(tx.mode || 'Cash')}</span></td>
        <td style="padding:8px 12px;font-weight:700;color:var(--grn);text-align:right;font-size:13px;white-space:nowrap">₹${tx.amount.toLocaleString('en-IN')}</td>
        <td style="padding:8px 6px;text-align:center;box-sizing:border-box">
          <button class="btn bo bsm" id="btn_bkd_${rowId}" onclick="togglePaymentBreakdown('${rowId}')" style="font-size:10.5px;padding:3px 7px;white-space:nowrap;cursor:pointer">👁 View Breakdown</button>
        </td>
      </tr>
      <tr id="row_bkd_${rowId}" style="display:none;background:var(--sub-row-bg, #fafbfc)">
        <td colspan="8" style="padding:8px 14px;border-top:none;border-bottom:1.5px solid var(--bdr)">
          <div style="font-size:10.5px;font-weight:700;color:var(--txt2);text-transform:uppercase;margin-bottom:4px">Allocations Included in Receipt ${escapeHtml(tx.receiptNo)}:</div>
          <table style="width:100%;font-size:11.5px;background:#ffffff;border:1px solid var(--bdr);border-radius:4px;overflow:hidden">
            <thead>
              <tr style="background:#f1f4f8">
                <th style="padding:4px 8px;font-size:10.5px;text-align:left;width:30px">#</th>
                <th style="padding:4px 8px;font-size:10.5px;text-align:left">Period</th>
                <th style="padding:4px 8px;font-size:10.5px;text-align:left">Category</th>
                <th style="padding:4px 8px;font-size:10.5px;text-align:right">Allocated Amount</th>
              </tr>
            </thead>
            <tbody>
              ${groupedAllocations.length > 0 ? groupedAllocations.map((it, itemIdx) => `
                <tr style="border-top:1px solid #f1f4f8">
                  <td style="padding:4px 8px;color:var(--txt2)">${itemIdx + 1}</td>
                  <td style="padding:4px 8px;font-weight:600">${escapeHtml(it.period)}</td>
                  <td style="padding:4px 8px"><span class="chip cb2" style="font-size:10px">${escapeHtml(it.type || 'Fee')}</span></td>
                  <td style="padding:4px 8px;text-align:right;font-weight:700;color:var(--grn)">₹${it.amount.toLocaleString('en-IN')}</td>
                </tr>
              `).join('') : `
                <tr>
                  <td colspan="4" style="padding:6px 8px;color:var(--txt2);text-align:center">Direct payment transaction of ₹${tx.amount.toLocaleString('en-IN')}</td>
                </tr>
              `}
            </tbody>
          </table>
        </td>
      </tr>
    `;
  }).join('');

  body.innerHTML = `
    <div style="background:var(--gl);border-radius:8px;padding:12px 16px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;border:1px solid #a9dfbf;flex-shrink:0">
      <div>
        <div style="font-size:11px;color:var(--grn);font-weight:600">Total Valid Fee Collections</div>
        <div style="font-size:22px;font-weight:700;color:var(--grn)">₹${totalColl.toLocaleString('en-IN')}</div>
      </div>
      <div style="text-align:right">
        <div style="font-size:12px;font-weight:700;color:var(--grn)">${totalRows.toLocaleString('en-IN')} receipt transaction(s)</div>
        <div style="font-size:10.5px;color:var(--txt2)">Grouped by original payment receipt</div>
      </div>
    </div>
    <div id="collectedTableContainer" style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;width:100%;border:1px solid var(--bdr);border-radius:6px;background:var(--card-bg)">
      <table style="width:100%;font-size:12px;border-collapse:collapse;table-layout:fixed">
        <colgroup>
          <col style="width:130px">
          <col style="width:18%">
          <col style="width:95px">
          <col style="width:18%">
          <col style="width:90px">
          <col style="width:85px">
          <col style="width:120px">
          <col style="width:135px">
        </colgroup>
        <thead style="position:sticky;top:0;background:var(--bg);z-index:2">
          <tr>
            <th style="padding:10px 12px;text-align:left">Receipt #</th>
            <th style="padding:10px 12px;text-align:left">Student</th>
            <th style="padding:10px 6px;text-align:center">Class</th>
            <th style="padding:10px 12px;text-align:left">Period</th>
            <th style="padding:10px 8px;text-align:center">Date</th>
            <th style="padding:10px 8px;text-align:center">Mode</th>
            <th style="padding:10px 12px;text-align:right">Amount Received</th>
            <th style="padding:10px 6px;text-align:center">Breakdown</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 4px 0 4px;font-size:12px;color:var(--txt2);flex-shrink:0">
      <div style="display:flex;align-items:center;gap:12px">
        <span>Showing <strong>${startIdx + 1}</strong>–<strong>${endIdx}</strong> of <strong>${totalRows}</strong> records</span>
        <div style="display:flex;align-items:center;gap:6px">
          <label style="font-size:11.5px">Rows per page:</label>
          <select onchange="changeCollectedPageSize(this.value)" style="padding:2px 6px;font-size:11.5px;border:1px solid var(--bdr);border-radius:4px;background:var(--input-bg);color:var(--txt)">
            <option value="25" ${pageSize === 25 ? 'selected' : ''}>25</option>
            <option value="50" ${pageSize === 50 ? 'selected' : ''}>50</option>
            <option value="100" ${pageSize === 100 ? 'selected' : ''}>100</option>
            <option value="200" ${pageSize === 200 ? 'selected' : ''}>200</option>
          </select>
        </div>
      </div>
      <div id="colPaginationControls" style="display:${totalPages > 1 ? 'flex' : 'none'};align-items:center;gap:6px">
        <button class="btn bo bsm" onclick="goToCollectedPage(1)" ${curPage === 1 ? 'disabled style="opacity:0.4;cursor:not-allowed"' : ''} title="First Page">⏮ First</button>
        <button class="btn bo bsm" onclick="goToCollectedPage(${curPage - 1})" ${curPage === 1 ? 'disabled style="opacity:0.4;cursor:not-allowed"' : ''} title="Previous Page">◀ Prev</button>
        <span style="font-weight:600;padding:0 6px">Page ${curPage} of ${totalPages}</span>
        <button class="btn bo bsm" onclick="goToCollectedPage(${curPage + 1})" ${curPage === totalPages ? 'disabled style="opacity:0.4;cursor:not-allowed"' : ''} title="Next Page">Next ▶</button>
        <button class="btn bo bsm" onclick="goToCollectedPage(${totalPages})" ${curPage === totalPages ? 'disabled style="opacity:0.4;cursor:not-allowed"' : ''} title="Last Page">Last ⏭</button>
      </div>
    </div>
  `;
}

function goToCollectedPage(page) {
  _colCurrentPage = page;
  renderCollectedTable();
  const c = document.getElementById('collectedTableContainer');
  if (c) c.scrollTop = 0;
}

function changeCollectedPageSize(val) {
  _colPageSize = parseInt(val) || 50;
  _colCurrentPage = 1;
  renderCollectedTable();
}

function togglePaymentBreakdown(rowId) {
  const row = document.getElementById(`row_bkd_${rowId}`);
  const btn = document.getElementById(`btn_bkd_${rowId}`);
  if (!row) return;
  if (row.style.display === 'none' || !row.style.display) {
    row.style.display = 'table-row';
    if (btn) btn.innerHTML = '▲ Hide Breakdown';
  } else {
    row.style.display = 'none';
    if (btn) btn.innerHTML = '👁 View Breakdown';
  }
}

function exportCollectedCSV() {
  const transactions = _cachedFilteredTransactions || [];
  if (!transactions.length) {
    toast('No collected payment records to export for current filter!', 'warning');
    return;
  }

  let csv = 'Receipt No,Admission No,Student Name,Class,Section,Billing Period,Payment Date,Payment Mode,Amount Received\n';
  transactions.forEach(tx => {
    const rNo = (tx.receiptNo || '').replace(/"/g, '""');
    const adm = (tx.admno || '').replace(/"/g, '""');
    const sName = (tx.studentName || '').replace(/"/g, '""');
    const cls = (tx.cls || '').replace(/"/g, '""');
    const sec = (tx.section || '').replace(/"/g, '""');
    const period = (tx._summaryPeriod || tx.period || '').replace(/"/g, '""');
    const dt = (tx.date || '').replace(/"/g, '""');
    const mode = (tx.mode || 'Cash').replace(/"/g, '""');
    const amt = Number(tx.amount) || 0;
    csv += `"${rNo}","${adm}","${sName}","${cls}","${sec}","${period}","${dt}","${mode}",${amt}\n`;
  });

  expCSV('fee_collection_report.csv', csv);
}

function printCollected() {
  const transactions = _cachedFilteredTransactions || [];
  if (!transactions.length) {
    toast('No collected payment records to print for current filter!', 'warning');
    return;
  }

  const s = DB.settings || {};
  const totalColl = transactions.reduce((a, r) => a + r.amount, 0);

  const selCls = document.getElementById('col_f_cls')?.value || '';
  const selSess = document.getElementById('col_f_sess')?.value || 'current';
  const selMode = document.getElementById('col_f_mode')?.value || '';
  const selDatePreset = document.getElementById('col_f_date_preset')?.value || 'all';
  const selDateFrom = document.getElementById('col_f_date_from')?.value || '';
  const selDateTo = document.getElementById('col_f_date_to')?.value || '';
  const selMo = document.getElementById('col_f_mo')?.value || '';

  const filterParts = [];
  if (selCls) filterParts.push(`Class: ${clL(selCls)}`);
  if (selSess && selSess !== 'all') filterParts.push(`Session: ${selSess === 'current' ? ((DB.settings && DB.settings.currentSession) || '2026–27') : selSess}`);
  if (selMode) filterParts.push(`Mode: ${selMode}`);
  if (selDatePreset === 'today') filterParts.push('Date: Today');
  else if (selDatePreset === 'this_month') filterParts.push('Date: This Month');
  else if (selDatePreset === 'custom') {
    if (selDateFrom || selDateTo) filterParts.push(`Date: ${selDateFrom || 'Start'} to ${selDateTo || 'End'}`);
  }
  if (selMo) filterParts.push(`Month: ${selMo}`);

  const filterSummary = filterParts.length > 0 ? filterParts.join(' | ') : 'All Records (No active filters)';

  const html = `<!DOCTYPE html><html><head><title>Fee Collection Report</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page-container { min-height: 100%; display: flex; flex-direction: column; }
    .content-wrap { flex: 1 0 auto; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 10px; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; }
    th { background: #27ae60; color: #fff; padding: 6px 8px; text-align: left; font-size: 10.5px; border: 1px solid #219653; }
    td { padding: 5px 8px; border-bottom: 1px solid #eee; font-size: 10px; }
    tr:nth-child(even) { background: #fafafa; }
    .hdr { text-align: center; margin-bottom: 12px; border-bottom: 2px solid #27ae60; padding-bottom: 8px; }
    .footer { margin-top: auto; padding-top: 16px; padding-bottom: 4px; display: flex; justify-content: space-between; font-size: 10.5px; color: #555; border-top: 1px solid #eee; page-break-inside: avoid; break-inside: avoid; }
  </style>
  </head><body>
  <div class="page-container">
    <div class="content-wrap">
      <div class="hdr">
        <div style="font-size:16px;font-weight:700;color:#27ae60">${escapeHtml(s.schoolName || 'School Management System')}</div>
        <div style="font-size:11px;color:#666">${escapeHtml(s.schoolAddr || '')} | Phone: ${escapeHtml(s.schoolPhone || '')}</div>
        <div style="font-size:13px;font-weight:600;margin-top:5px">Fee Collection Ledger Report (Receipt Summary)</div>
        <div style="font-size:10.5px;color:#555;margin-top:3px;font-style:italic">${escapeHtml(filterSummary)}</div>
        <div style="font-size:11px;color:#666;margin-top:2px">Generated: ${new Date().toLocaleDateString('en-IN')}</div>
      </div>
      <div style="background:#e8f8f5;border:1px solid #a9dfbf;padding:10px 14px;margin-bottom:12px;display:flex;justify-content:space-between">
        <div><strong>Total Collections:</strong> ₹${totalColl.toLocaleString('en-IN')}</div>
        <div><strong>Total Receipts:</strong> ${transactions.length.toLocaleString('en-IN')}</div>
      </div>
      <table>
        <thead>
          <tr>
            <th style="width:110px">Receipt #</th>
            <th>Student</th>
            <th style="width:75px">Class</th>
            <th>Billing Period</th>
            <th style="width:85px;text-align:center">Date</th>
            <th style="width:80px;text-align:center">Mode</th>
            <th style="text-align:right;width:110px">Amount Received</th>
          </tr>
        </thead>
        <tbody>
          ${transactions.map(tx => {
            const summaryPeriod = tx._summaryPeriod || getTransactionSummaryPeriod(tx);
            return `
            <tr>
              <td><strong style="font-family:monospace">${escapeHtml(tx.receiptNo)}</strong></td>
              <td>${escapeHtml(tx.studentName)} (${escapeHtml(tx.admno)})</td>
              <td>${clL(tx.cls)}${tx.section ? ' (' + escapeHtml(tx.section) + ')' : ''}</td>
              <td>${escapeHtml(summaryPeriod)}</td>
              <td style="text-align:center">${escapeHtml(tx.date || '–')}</td>
              <td style="text-align:center">${escapeHtml(tx.mode || 'Cash')}</td>
              <td style="text-align:right;font-weight:700;color:#27ae60">₹${tx.amount.toLocaleString('en-IN')}</td>
            </tr>
          `;
          }).join('')}
        </tbody>
      </table>
    </div>
    <div class="footer">
      <span>Student Fee Ledger | SHIKSHA – School Management Software</span>
      <span>Authorized Signatory: <strong>${escapeHtml(s.principalName || 'Principal')}</strong></span>
      <span>Printed on: ${new Date().toLocaleString('en-IN')}</span>
    </div>
  </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) {
      w.document.write(html);
      w.document.close();
    }
  }
}

// Filtered Pending Details Modal & Multi-Filter Logic
let cachedFilteredPendingRows = [];

function getPendingFeesDueList(options = {}) {
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [curStartY, curEndY] = parseSessionYears(curSess);
  const selCls = options.cls || '';
  const selSessMode = options.sessMode || 'current';
  const selDueType = options.dueType || 'current';
  const selMonth = options.month || '';
  const selYear = options.year ? parseInt(options.year) : null;

  const cacheKey = `${curSess}_${selCls}_${selSessMode}_${selDueType}_${selMonth}_${selYear || ''}`;
  if (_idxPendingFeesDueList.has(cacheKey) && !_indicesDirty) {
    return _idxPendingFeesDueList.get(cacheKey);
  }

  let rows = [];
  const activeStudents = getActiveStudents();
  const targetStudents = selCls ? activeStudents.filter(s => s.cls === selCls) : activeStudents;

  targetStudents.forEach(s => {
    // 1. Process verified previous session arrears if dueType is 'arrears' or 'all'
    const shouldIncludeArrears = (selDueType === 'arrears') ||
      (selSessMode === 'all') ||
      (selDueType === 'all' && (!selMonth || selMonth === 'April'));

    if (shouldIncludeArrears) {
      const arrearsList = getStudentPreviousArrearsBreakdown(s, curSess);
      arrearsList.forEach(item => {
        // If a specific month filter is active (e.g. September), only include if item matches that month or if dueType is strictly 'arrears'
        if (selMonth && selDueType !== 'arrears') {
          if (!item.period.includes(selMonth) && item.period !== 'Historical period unavailable' && !item.isUnallocated && !(item.category && item.category.includes('Unallocated'))) {
            return;
          }
        }
        rows.push({
          studentId: s.id,
          name: s.name,
          admno: s.admno,
          cls: s.cls,
          section: s.section || 'A',
          phone: s.phone,
          mo: item.period,
          yr: item.session,
          feeType: item.category,
          amount: item.remainingAmount,
          isArrears: true,
          isUnallocated: item.isUnallocated || false,
          arrearSession: item.session,
          arrearPeriod: item.period
        });
      });
    }

    // 2. Current session dues (if dueType is 'current' or 'all')
    if (selDueType === 'current' || selDueType === 'all') {
      const monthsToCheck = selMonth ? [selMonth] : MONTHS_LIST;

      monthsToCheck.forEach(m => {
        const mIdx = MONTHS_LIST.indexOf(m);
        const y = selYear || ((mIdx < 9) ? curStartY : curEndY);

        // Check period validity for student and current calendar due status
        if (!isPeriodValidForStudent(s, m, y)) return;
        if (!isFeeRecordCurrentlyDue(m, y, curSess)) return;

        const key = `${s.id}_${m}_${y}`;
        const feeArr = (DB.fees && Array.isArray(DB.fees[key])) ? DB.fees[key] : null;

        // A. School Fee
        let schoolRem = 0;
        if (feeArr && feeArr.length > 0) {
          const sf = feeArr.find(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
          if (sf && !sf.paid) {
            const amt = Number(sf.amount) || 0;
            const pPaid = Number(sf.partialPaid) || 0;
            schoolRem = (sf.partialRemaining !== undefined && sf.partialRemaining !== null) ? Number(sf.partialRemaining) : (amt - pPaid);
          }
        } else {
          const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { tuition: 400 };
          const cfg = getStudentFeeConfig(s.id);
          if (cfg.tuition !== false) {
            const schoolAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
              ? Number(cfg.customTuition) : struct.tuition;
            let paidAmt = 0;
            const stPayments = _idxPaymentsByStudent.get(s.id);
            if (stPayments && stPayments.length > 0) {
              stPayments.forEach(p => {
                if (Array.isArray(p.items)) {
                  p.items.forEach(it => {
                    if (it.month === m && Number(it.year) === Number(y) && (it.type === 'School Fee' || it.type === 'Tuition')) {
                      paidAmt += (Number(it.paidAmount !== undefined ? it.paidAmount : (it.baseAmount || it.amount)) || 0);
                    }
                  });
                }
              });
            }
            schoolRem = Math.max(0, schoolAmt - paidAmt);
          }
        }

        if (schoolRem > 0) {
          rows.push({
            studentId: s.id,
            name: s.name,
            admno: s.admno,
            cls: s.cls,
            section: s.section || 'A',
            phone: s.phone,
            mo: m,
            yr: y,
            feeType: 'School Fee',
            amount: schoolRem,
            isArrears: false
          });
        }

        // B. Exam Fee (September, December, March)
        if (['September', 'December', 'March'].includes(m)) {
          if (!isExamFeeAlreadyPaid(s.id, m, y)) {
            let examRem = 0;
            if (feeArr && feeArr.length > 0) {
              const ef = feeArr.find(f => f.enabled !== false && f.type === 'Exam Fee');
              if (ef && !ef.paid) {
                const amt = Number(ef.amount) || 0;
                const pPaid = Number(ef.partialPaid) || 0;
                examRem = (ef.partialRemaining !== undefined && ef.partialRemaining !== null) ? Number(ef.partialRemaining) : (amt - pPaid);
              }
            } else {
              const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { examFee: 200 };
              const cfg = getStudentFeeConfig(s.id);
              if (cfg.examEnabled !== false) {
                examRem = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
                  ? Number(cfg.examFee) : (struct.examFee || 200);
              }
            }

            if (examRem > 0) {
              rows.push({
                studentId: s.id,
                name: s.name,
                admno: s.admno,
                cls: s.cls,
                section: s.section || 'A',
                phone: s.phone,
                mo: m,
                yr: y,
                feeType: 'Exam Fee',
                amount: examRem,
                isArrears: false
              });
            }
          }
        }

        // C. Admission Fee (April only)
        if (m === 'April') {
          const admStat = getStudentAdmissionFeeStatus(s.id, curSess);
          if (admStat.isDue && admStat.remainingAmount > 0) {
            rows.push({
              studentId: s.id,
              name: s.name,
              admno: s.admno,
              cls: s.cls,
              section: s.section || 'A',
              phone: s.phone,
              mo: 'April',
              yr: y,
              feeType: 'Admission Fee',
              amount: admStat.remainingAmount,
              isArrears: false
            });
          }
        }
      });
    }
  });

  // Sort rows chronologically by period then student
  rows.sort((a, b) => {
    if (a.isArrears && !b.isArrears) return -1;
    if (!a.isArrears && b.isArrears) return 1;
    const ka = getFeeYearMonthSortKey(a.mo, a.yr);
    const kb = getFeeYearMonthSortKey(b.mo, b.yr);
    if (ka !== kb) return ka - kb;
    return a.name.localeCompare(b.name);
  });

  _idxPendingFeesDueList.set(cacheKey, rows);
  return rows;
}

function showPendingDetail() {
  const modeSel = document.getElementById('db_period_mode');
  const mode = modeSel ? modeSel.value : 'current_month';
  const today = new Date();
  const curMo = SYS_MONTHS[today.getMonth()] || 'October';

  const clsSel = document.getElementById('pend_f_cls');
  if (clsSel) {
    clsSel.innerHTML = '<option value="">All Classes</option>' + CLASSES.map(c => `<option value="${c}">${clL(c)}</option>`).join('');
    clsSel.value = '';
  }

  const moSel = document.getElementById('pend_f_mo');
  const typeSel = document.getElementById('pend_f_type');
  const sessSel = document.getElementById('pend_f_sess');

  if (sessSel) sessSel.value = 'current';

  if (mode === 'full_session') {
    if (moSel) moSel.value = '';
    if (typeSel) typeSel.value = 'all';
  } else if (mode === 'custom_month' || mode === 'select_month') {
    const custMo = document.getElementById('db_mo')?.value || curMo;
    if (moSel) moSel.value = custMo;
    if (typeSel) typeSel.value = 'current';
  } else {
    // current_month
    if (moSel) moSel.value = curMo;
    if (typeSel) typeSel.value = 'current';
  }

  renderPendingFilteredTable();
  openM('pendingM');
}

function renderPendingFilteredTable() {
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const selCls = document.getElementById('pend_f_cls')?.value || '';
  const selSessMode = document.getElementById('pend_f_sess')?.value || 'current';
  const selDueType = document.getElementById('pend_f_type')?.value || 'current';
  const selMonth = document.getElementById('pend_f_mo')?.value || '';

  const rawRows = getPendingFeesDueList({
    cls: selCls,
    sessMode: selSessMode,
    dueType: selDueType,
    month: selMonth
  });

  const students = getConsolidatedPendingStudents(rawRows, curSess);
  cachedFilteredPendingRows = students;
  const body = document.getElementById('pendingBody');
  if (!body) return;

  if (!students.length) {
    body.innerHTML = '<div class="empty" style="color:var(--grn);padding:24px 0">✓ No outstanding dues found matching the selected report filters!</div>';
    return;
  }

  const totalDue = students.reduce((a, s) => a + s.totalAmount, 0);
  const totalItemCount = students.reduce((a, s) => a + s.breakdown.length, 0);

  body.innerHTML = `
    <div style="background:var(--rl);border-radius:8px;padding:12px 18px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;border:1px solid #f5b7b1;flex-shrink:0">
      <div>
        <div style="font-size:11.5px;color:var(--red);font-weight:600">Total Filtered Pending Dues</div>
        <div style="font-size:22px;font-weight:700;color:var(--red)">₹${totalDue.toLocaleString('en-IN')}</div>
      </div>
      <div style="text-align:right">
        <div style="font-size:12px;color:var(--red);font-weight:700">${students.length} student(s) · ${totalItemCount} due category line(s)</div>
        <div style="font-size:11px;color:var(--txt2);margin-top:2px">Active Session: ${curSess}</div>
      </div>
    </div>
    <div style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;width:100%;border:1px solid var(--bdr);border-radius:8px">
      <table style="width:100%;border-collapse:collapse;font-size:12.5px;table-layout:fixed">
        <colgroup>
          <col style="width:78px">
          <col style="width:15%">
          <col style="width:88px">
          <col style="width:15%">
          <col style="width:125px">
          <col style="width:auto">
          <col style="width:135px">
        </colgroup>
        <thead style="position:sticky;top:0;background:var(--bg);z-index:2">
          <tr>
            <th style="padding:11px 8px;text-align:center">Adm No</th>
            <th style="padding:11px 10px">Student Name</th>
            <th style="padding:11px 6px;text-align:center">Class/Sec</th>
            <th style="padding:11px 10px">Father Name</th>
            <th style="padding:11px 10px">Phone</th>
            <th style="padding:11px 10px">Fee Breakdown</th>
            <th style="padding:11px 12px;text-align:right">Total Amount Due</th>
          </tr>
        </thead>
        <tbody>
          ${students.map(r => `<tr>
            <td style="padding:10px 8px;text-align:center;vertical-align:top"><span class="chip cb2" style="font-size:11px">${escapeHtml(r.admno)}</span></td>
            <td style="padding:10px 10px;vertical-align:top;word-break:break-word"><strong>${escapeHtml(r.name)}</strong></td>
            <td style="padding:10px 6px;text-align:center;vertical-align:top"><span class="chip cr" style="font-size:11px">${clL(r.cls)}${r.section ? ' (' + escapeHtml(r.section) + ')' : ''}</span></td>
            <td style="padding:10px 10px;vertical-align:top;word-break:break-word">${escapeHtml(r.father || '–')}</td>
            <td style="padding:10px 10px;vertical-align:top;white-space:nowrap"><a href="tel:${escapeHtml(r.phone)}" style="color:var(--blu);font-weight:600;text-decoration:none">📞 ${escapeHtml(r.phone || '–')}</a></td>
            <td style="padding:10px 10px;vertical-align:top">
              <div style="font-size:12px;line-height:1.5;color:var(--txt)">
                ${r.breakdown.map(it => `
                  <div style="margin-bottom:3px;word-break:break-word">
                    • <strong>${escapeHtml(it.category)}:</strong> ${escapeHtml(it.period)} — <span style="font-weight:600;color:var(--txt)">₹${it.amount.toLocaleString('en-IN')}</span>
                  </div>
                `).join('')}
              </div>
            </td>
            <td style="padding:10px 12px;vertical-align:top;font-weight:700;color:var(--red);text-align:right;white-space:nowrap;font-size:14px">₹${r.totalAmount.toLocaleString('en-IN')}</td>
          </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

async function expPendingCSV() {
  if (!cachedFilteredPendingRows.length) {
    toast('No pending records to export for current filter!', 'warning');
    return;
  }
  let csv = 'Admission No,Student Name,Class,Section,Father Name,Phone,Due Period,Fee Breakdown,Total Amount Due\n';
  cachedFilteredPendingRows.forEach(r => {
    const cName = (r.name || '').replace(/"/g, '""');
    const fName = (r.father || '').replace(/"/g, '""');
    const period = (r.duePeriod || r.displayPeriod || '').replace(/"/g, '""');
    const bkdText = (r.breakdown || []).map(it => `${it.category}: ${it.period} - ₹${it.amount}`).join('; ').replace(/"/g, '""');
    const amt = r.totalAmount !== undefined ? r.totalAmount : r.amount;
    csv += `"${r.admno}","${cName}","${r.cls}","${r.section}","${fName}","${r.phone || ''}","${period}","${bkdText}",${amt}\n`;
  });
  await expCSV('pending_fee_report.csv', csv);
}

function printPendingList() {
  const body = document.getElementById('pendingBody');
  if (!body) return;
  const s = DB.settings || {};
  const html = `<!DOCTYPE html><html><head><title>Pending Fee Report</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page-container { min-height: 100%; display: flex; flex-direction: column; }
    .content-wrap { flex: 1 0 auto; }
    table { width: 100%; border-collapse: collapse; font-size: 10px; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; }
    th { background: #c0392b; color: #fff; padding: 6px 8px; text-align: left; font-size: 10.5px; }
    td { padding: 5px 8px; border-bottom: 1px solid #eee; vertical-align: top; font-size: 10px; }
    tr:nth-child(even) { background: #fafafa; }
    .hdr { text-align: center; margin-bottom: 12px; border-bottom: 2px solid #c0392b; padding-bottom: 8px; }
    .footer { margin-top: auto; padding-top: 16px; padding-bottom: 4px; display: flex; justify-content: space-between; font-size: 10.5px; color: #555; border-top: 1px solid #eee; page-break-inside: avoid; break-inside: avoid; }
  </style>
  </head><body>
  <div class="page-container">
    <div class="content-wrap">
      <div class="hdr">
        <div style="font-size:16px;font-weight:700;color:#c0392b">${escapeHtml(s.schoolName || 'School Management System')}</div>
        <div style="font-size:11px;color:#666">${escapeHtml(s.schoolAddr || '')} | Phone: ${escapeHtml(s.schoolPhone || '')}</div>
        <div style="font-size:13px;font-weight:600;margin-top:5px">Pending Fees Summary Report</div>
        <div style="font-size:11px;color:#666">Generated: ${new Date().toLocaleDateString('en-IN')}</div>
      </div>
      ${body.innerHTML}
    </div>
    <div class="footer">
      <span>Pending Fee Defaulters List | SHIKSHA – School Management Software</span>
      <span>Authorized Signatory: <strong>${escapeHtml(s.principalName || 'Principal')}</strong></span>
      <span>Printed on: ${new Date().toLocaleString('en-IN')}</span>
    </div>
  </div>
  </body></html>`;
  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) {
      w.document.write(html);
      w.document.close();
    }
  }
}

// ============================================================
// 2. STUDENT MANAGEMENT
// ============================================================
let stCurrentPage = 1;
let stPageSize = 50;
let stTotalFiltered = 0;
let stTotalPages = 1;

function renderSt() {
  fillDDs();
  ensurePerformanceIndices();

  const cls = document.getElementById('fCls')?.value || '';
  const gen = document.getElementById('fGen')?.value || '';
  const stat = document.getElementById('fStat')?.value || '';
  const q = document.getElementById('gSch')?.value.trim().toLowerCase() || '';

  let list = DB.students || [];
  if (cls) list = list.filter(s => s.cls === cls);
  if (gen) list = list.filter(s => s.gender === gen);
  if (stat) list = list.filter(s => (s.status || 'Active') === stat);
  if (q) {
    list = list.filter(s => s._searchStr ? s._searchStr.includes(q) : (
      (s.name && s.name.toLowerCase().includes(q)) ||
      (s.father && s.father.toLowerCase().includes(q)) ||
      String(s.admno).toLowerCase().includes(q) ||
      (s.srNo && String(s.srNo).toLowerCase().includes(q))
    ));
  }

  stTotalFiltered = list.length;
  window.stTotalFiltered = stTotalFiltered;

  const pageSize = (stPageSize === 'all') ? (list.length || 1) : parseInt(stPageSize) || 50;
  stTotalPages = Math.max(1, Math.ceil(list.length / pageSize));
  if (stCurrentPage > stTotalPages) stCurrentPage = stTotalPages;
  if (stCurrentPage < 1) stCurrentPage = 1;

  const startIdx = (stCurrentPage - 1) * pageSize;
  const endIdx = (stPageSize === 'all') ? list.length : Math.min(startIdx + pageSize, list.length);
  const pagedList = list.slice(startIdx, endIdx);

  updateStudentsPaginationUI(startIdx, endIdx, list.length);

  const tb = document.getElementById('sTb');
  if (!tb) return;
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="9" class="empty">No students found matching current filters</td></tr>';
    return;
  }

  tb.innerHTML = pagedList.map(s => {
    const isLeft = s.status === 'Left School' || s.status === 'School Left';
    const stClass = s.status === 'Active' ? 'cg' : s.status === 'Inactive' ? 'cy' : isLeft ? 'cgr' : 'cb2';
    const srChip = s.srNo ? `<span class="chip" style="background:var(--card);border:1px solid var(--bdr);font-size:11px">${escapeHtml(s.srNo)}</span>` : '<span style="color:var(--txt2);font-size:11px">–</span>';
    const initials = (s.name || '?').split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();
    const avatarHtml = s.photo
      ? `<span class="st-avatar-wrap" data-photo="${escapeHtml(s.photo)}"><img class="st-avatar-img" src="" alt=""><span class="st-avatar-fallback">${escapeHtml(initials)}</span></span>`
      : `<span class="st-avatar-wrap"><span class="st-avatar-fallback">${escapeHtml(initials)}</span></span>`;
    return `<tr class="${isLeft ? 'st-row-left' : ''}">
      <td><span class="chip cb2">${escapeHtml(String(s.admno || ''))}</span></td>
      <td style="text-align:center">${srChip}</td>
      <td>
        <div class="st-name-cell">
          ${avatarHtml}
          <span class="st-name-text" title="${escapeHtml(s.name || '')}">${escapeHtml(s.name || '')}</span>
        </div>
      </td>
      <td><span class="chip cr">${clL(s.cls)}</span> <span style="font-size:11px;color:var(--txt2);margin-left:4px">Sec ${escapeHtml(s.section || 'A')}</span></td>
      <td><div class="st-text-cell" title="${escapeHtml(s.father || '')}">${escapeHtml(s.father || '')}</div></td>
      <td><a href="tel:${escapeHtml(s.phone || '')}" class="st-phone-link">${escapeHtml(s.phone || '')}</a></td>
      <td>${escapeHtml(s.gender || '')}</td>
      <td style="text-align:center"><span class="chip ${stClass}">${escapeHtml(s.status || 'Active')}</span></td>
      <td class="st-actions-cell">
        <div class="st-actions-wrap">
          <button class="btn bo bsm st-action-btn" title="View Profile" onclick="viewProf(${s.id})">👁</button>
          <button class="btn bo bsm st-action-btn" title="Edit Student" onclick="editSt(${s.id})">✏</button>
          <button class="btn bd bsm st-action-btn" title="Archive / Delete" onclick="delSt(${s.id})">🗑</button>
        </div>
      </td>
    </tr>`;
  }).join('');

  // Asynchronously populate visible student avatar images (only for current page)
  const avatarWraps = tb.querySelectorAll('.st-avatar-wrap[data-photo]');
  avatarWraps.forEach(wrap => {
    const photoFile = wrap.getAttribute('data-photo');
    if (!photoFile) return;
    resolveStudentPhotoUrl(photoFile).then(uri => {
      if (!uri) return;
      const img = wrap.querySelector('.st-avatar-img');
      const fallback = wrap.querySelector('.st-avatar-fallback');
      if (img) {
        img.src = uri;
        img.style.display = 'block';
        if (fallback) fallback.style.display = 'none';
      }
    });
  });
}

function updateStudentsPaginationUI(startIdx, endIdx, total) {
  const infoEl = document.getElementById('stPageInfo');
  const labelEl = document.getElementById('stPageNumberLabel');
  const btnFirst = document.getElementById('stBtnFirst');
  const btnPrev = document.getElementById('stBtnPrev');
  const btnNext = document.getElementById('stBtnNext');
  const btnLast = document.getElementById('stBtnLast');
  const selEl = document.getElementById('stPageSizeSel');
  const controlsEl = document.getElementById('stPaginationControls');
  if (controlsEl) {
    controlsEl.style.display = (stTotalPages > 1) ? 'flex' : 'none';
  }

  if (infoEl) {
    if (total === 0) infoEl.textContent = 'No records found';
    else infoEl.textContent = `Showing ${startIdx + 1}–${endIdx} of ${total} students`;
  }
  if (labelEl) {
    labelEl.textContent = `Page ${stCurrentPage} of ${stTotalPages}`;
  }
  if (btnFirst) btnFirst.disabled = (stCurrentPage <= 1);
  if (btnPrev) btnPrev.disabled = (stCurrentPage <= 1);
  if (btnNext) btnNext.disabled = (stCurrentPage >= stTotalPages);
  if (btnLast) btnLast.disabled = (stCurrentPage >= stTotalPages);
  if (selEl && String(selEl.value) !== String(stPageSize)) selEl.value = stPageSize;
}

function goToStudentsPage(p) {
  const targetPage = Math.max(1, Math.min(parseInt(p) || 1, stTotalPages));
  if (targetPage !== stCurrentPage) {
    stCurrentPage = targetPage;
    renderSt();
  }
}

function changeStudentsPageSize(size) {
  stPageSize = (size === 'all') ? 'all' : parseInt(size) || 50;
  stCurrentPage = 1;
  renderSt();
}

// Helper: Get local date formatted as YYYY-MM-DD
function getTodayLocalDate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Helper: Get currently configured active academic session
function getActiveAcademicSession() {
  if (DB.settings && DB.settings.currentSession && String(DB.settings.currentSession).trim()) {
    return String(DB.settings.currentSession).trim();
  }
  const activeSess = (DB.sessions || []).find(s => s.active === true || s.status === 'Active');
  if (activeSess && activeSess.name && String(activeSess.name).trim()) {
    return String(activeSess.name).trim();
  }
  return '';
}

// Helper: Extract highest previously issued numeric admission number
function getMaxIssuedAdmissionNumber(specificPrefix) {
  const prefix = (specificPrefix !== undefined)
    ? specificPrefix
    : ((DB && DB.settings && DB.settings.admissionPrefix) ? DB.settings.admissionPrefix : '');
  const prefixNorm = String(prefix || '').trim().toLowerCase();

  let maxIssued = 0;
  ((DB && DB.students) || []).forEach(s => {
    const adm = String(s.admno || '').trim();
    if (!adm) return;

    if (prefixNorm) {
      if (adm.toLowerCase().startsWith(prefixNorm)) {
        const numPart = parseInt(adm.slice(prefix.length), 10);
        if (!isNaN(numPart) && numPart > maxIssued) {
          maxIssued = numPart;
        }
      }
    } else {
      const numPart = parseInt(adm, 10);
      if (!isNaN(numPart) && String(numPart) === adm && numPart > maxIssued) {
        maxIssued = numPart;
      }
    }
  });
  return maxIssued;
}

// Helper: Generate next guaranteed unique admission number adhering to sequence rules
function generateNextUniqueAdmissionNumber() {
  const prefix = (DB.settings && DB.settings.admissionPrefix) ? DB.settings.admissionPrefix : '';
  const existingSet = new Set((DB.students || []).map(s => String(s.admno || '').trim().toLowerCase()));

  const maxIssued = getMaxIssuedAdmissionNumber(prefix);
  const configured = parseInt(DB.nextAdm, 10);

  // Sequence Determination Rules:
  // 1. In a fresh database or when prefix has never been used (maxIssued === 0), start from configured value (or 1)
  // 2. When admissions already exist (maxIssued > 0), the sequence continues safely without creating duplicates.
  //    If configured is greater than maxIssued, allow the safe forward jump; otherwise continue from maxIssued + 1.
  let startSeq = 1;
  if (maxIssued === 0) {
    startSeq = (configured && configured > 0) ? configured : 1;
  } else {
    startSeq = (configured && configured > maxIssued) ? configured : (maxIssued + 1);
  }

  let seq = startSeq;
  let candidate = prefix + String(seq);
  while (existingSet.has(candidate.toLowerCase())) {
    seq++;
    candidate = prefix + String(seq);
  }

  return {
    admno: candidate,
    nextSeq: seq + 1,
    maxIssued: maxIssued,
    startSeq: startSeq
  };
}

// Helper: Populate student form section dropdown based on class configuration
function populateStudentSections(cls, currentSec = 'A') {
  const secEl = document.getElementById('s_sec');
  if (!secEl) return;
  const configured = (DB.classSections && DB.classSections[cls]) ? DB.classSections[cls] : [];
  let secNames = configured.map(s => s.name).filter(Boolean);
  if (!secNames.length) {
    secNames = ['A', 'B', 'C', 'D'];
  }
  if (currentSec && !secNames.includes(currentSec)) {
    secNames.push(currentSec);
  }
  secEl.innerHTML = secNames.map(s => `<option value="${escapeHtml(s)}"${s === currentSec ? ' selected' : ''}>Section ${escapeHtml(s)}</option>`).join('');
}

function onStudentFormClassChange() {
  const cls = document.getElementById('s_cl')?.value;
  const currentSec = document.getElementById('s_sec')?.value || 'A';
  populateStudentSections(cls, currentSec);
}

function openAddStudent(btn) {
  resetForm();
  showPage('addstudent', btn || null);
}

// ==========================================
// STUDENT PHOTO MANAGEMENT
// ==========================================
let pendingStudentPhotoAction = null; // null | { type: 'set', sourcePath, previewDataUri, fileName } | { type: 'remove' }
let currentEditingStudentPhoto = '';
const studentPhotoCache = new Map();

async function resolveStudentPhotoUrl(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const cleanName = filename.trim();
  if (!cleanName) return null;
  if (studentPhotoCache.has(cleanName)) {
    return studentPhotoCache.get(cleanName);
  }
  if (window.electronAPI && typeof window.electronAPI.getStudentPhotoData === 'function') {
    try {
      const dataUri = await window.electronAPI.getStudentPhotoData(cleanName);
      if (dataUri) {
        studentPhotoCache.set(cleanName, dataUri);
        return dataUri;
      }
    } catch (err) {
      console.warn('Could not load student photo:', cleanName, err);
    }
  }
  return null;
}

async function chooseStudentPhoto() {
  if (!window.electronAPI || typeof window.electronAPI.selectStudentPhoto !== 'function') {
    toast('Photo selection is only supported in the desktop app.', 'warning');
    return;
  }
  try {
    const res = await window.electronAPI.selectStudentPhoto();
    if (!res || res.canceled) {
      // User cancelled dialog cleanly without errors
      return;
    }
    if (res.error) {
      toast(res.error, 'error');
      const statusTxt = document.getElementById('s_photo_status');
      if (statusTxt) statusTxt.textContent = res.error;
      return;
    }
    if (!res.sourcePath || !res.previewDataUri) {
      toast('Failed to load image preview. Please try another file.', 'error');
      return;
    }

    pendingStudentPhotoAction = {
      type: 'set',
      sourcePath: res.sourcePath,
      previewDataUri: res.previewDataUri,
      fileName: res.fileName
    };
    
    const prevImg = document.getElementById('s_photo_prev');
    const placeholder = document.getElementById('s_photo_placeholder');
    const removeBtn = document.getElementById('btnRemoveStudentPhoto');
    const statusTxt = document.getElementById('s_photo_status');

    if (prevImg) {
      prevImg.src = res.previewDataUri;
      prevImg.style.display = 'block';
    }
    if (placeholder) placeholder.style.display = 'none';
    if (removeBtn) removeBtn.style.display = 'inline-flex';
    if (statusTxt) statusTxt.textContent = `Selected: ${res.fileName} (${(res.size / 1024).toFixed(0)} KB)`;
  } catch (err) {
    console.error('Error selecting photo:', err);
    toast(err.message || 'Failed to select student photo.', 'error');
  }
}

function removeStudentPhoto() {
  pendingStudentPhotoAction = { type: 'remove' };
  currentEditingStudentPhoto = '';
  const prevImg = document.getElementById('s_photo_prev');
  const placeholder = document.getElementById('s_photo_placeholder');
  const removeBtn = document.getElementById('btnRemoveStudentPhoto');
  const statusTxt = document.getElementById('s_photo_status');

  if (prevImg) {
    prevImg.src = '';
    prevImg.style.display = 'none';
  }
  if (placeholder) placeholder.style.display = 'flex';
  if (removeBtn) removeBtn.style.display = 'none';
  if (statusTxt) statusTxt.textContent = 'Photo removed (will be cleared when saved)';
}

let isStudentSaving = false;

async function saveStudent() {
  if (isStudentSaving) {
    console.warn('Student save operation already in progress, ignoring duplicate trigger.');
    return;
  }
  isStudentSaving = true;
  try {
    const name = String(document.getElementById('s_n')?.value || '').trim();
  const father = String(document.getElementById('s_f')?.value || '').trim();
  const mother = String(document.getElementById('s_m')?.value || '').trim();
  const dob = String(document.getElementById('s_dob')?.value || '').trim();
  const gender = String(document.getElementById('s_g')?.value || '').trim();
  const phone = String(document.getElementById('s_ph')?.value || '').trim();
  const address = String(document.getElementById('s_ad')?.value || '').trim();
  const cls = String(document.getElementById('s_cl')?.value || '').trim();
  const section = String(document.getElementById('s_sec')?.value || '').trim();
  const eid = String(document.getElementById('s_eid')?.value || '').trim();

  // 1. Mandatory Fields Validation
  const missing = [];
  if (!name) missing.push('Student Name');
  if (!father) missing.push("Father's Name");
  if (!mother) missing.push("Mother's Name");
  if (!dob) missing.push('Date of Birth');
  if (!gender) missing.push('Gender');
  if (!phone) missing.push('Phone Number');
  if (!address) missing.push('Residential Address');
  if (!cls) missing.push('Class');
  if (!section) missing.push('Section');

  if (missing.length > 0) {
    toast(`Please fill all required fields: ${missing.join(', ')}`, 'error');
    return;
  }

  // 2. Academic Session Handling
  const activeSession = getActiveAcademicSession();
  let session = '';
  if (eid) {
    const existingStudent = DB.students.find(s => s.id === parseInt(eid));
    if (!existingStudent) {
      toast('Student record not found for editing!', 'error');
      return;
    }
    // Strictly preserve existing student's session
    session = existingStudent.session || activeSession;
    if (!session) {
      toast('No active academic session is configured. Please configure an academic session first.', 'error');
      return;
    }
  } else {
    // For new student, active session must be configured
    if (!activeSession) {
      toast('Cannot add student: No active academic session is currently configured. Please configure an active academic session in Settings or Academic Sessions first.', 'error');
      return;
    }
    session = activeSession;
  }

  // 3. Prevent Duplicate Roll Numbers within same class and section
  const rollno = String(document.getElementById('s_rn')?.value || '').trim();
  if (rollno) {
    const normRoll = rollno.toLowerCase();
    const normCls = String(cls).trim().toLowerCase();
    const normSec = String(section).trim().toLowerCase();

    const conflict = (DB.students || []).find(s => {
      if (eid && s.id === parseInt(eid)) return false;
      if (s.status === 'Inactive') return false; // Inactive / archived students do not block roll numbers
      const sRoll = String(s.rollno || '').trim().toLowerCase();
      if (!sRoll) return false;
      const sCls = String(s.cls || '').trim().toLowerCase();
      const sSec = String(s.section || 'A').trim().toLowerCase();
      return sRoll === normRoll && sCls === normCls && sSec === normSec;
    });

    if (conflict) {
      toast(`Duplicate Roll Number! Roll Number "${rollno}" is already assigned to student "${conflict.name}" (Adm: ${conflict.admno}) in Class ${clL(cls)}, Section ${section}.`, 'error');
      return;
    }
  }

  // 3b. Student SR No. Uniqueness Validation (Optional field, but must be unique if provided)
  const srNo = String(document.getElementById('s_srn')?.value || '').trim();
  if (srNo) {
    const normSr = srNo.toLowerCase();
    const conflictSr = (DB.students || []).find(s => {
      if (eid && s.id === parseInt(eid)) return false;
      const otherSr = String(s.srNo || '').trim().toLowerCase();
      return otherSr && otherSr === normSr;
    });
    if (conflictSr) {
      toast(`Duplicate SR Number! SR Number "${srNo}" is already assigned to student "${conflictSr.name}" (Adm: ${conflictSr.admno}). SR Numbers must be unique.`, 'error');
      const srInput = document.getElementById('s_srn');
      if (srInput) srInput.focus();
      return;
    }
  }

  // 4. Admission Number & Admission Date Handling
  let admVal = '';
  let admissionDate = '';

  if (eid) {
    const existingStudent = DB.students.find(s => s.id === parseInt(eid));
    admVal = existingStudent.admno; // Strictly preserve existing admission number
    admissionDate = existingStudent.admissionDate || getTodayLocalDate(); // Strictly preserve existing admission date

    // Validate that admVal is unique across other students
    const duplicate = (DB.students || []).find(s => s.id !== parseInt(eid) && String(s.admno).trim().toLowerCase() === String(admVal).trim().toLowerCase());
    if (duplicate) {
      toast(`Admission number "${admVal}" is already in use by another student (${duplicate.name})!`, 'error');
      return;
    }
  } else {
    // Generate next unique admission number
    const gen = generateNextUniqueAdmissionNumber();
    admVal = gen.admno;
    admissionDate = getTodayLocalDate();

    // Final safety validation at save time across ALL existing students (active & inactive)
    const existingConflict = (DB.students || []).find(s => String(s.admno || '').trim().toLowerCase() === String(admVal).trim().toLowerCase());
    if (existingConflict) {
      toast(`Admission number "${admVal}" already exists for student "${existingConflict.name}"! Sequence auto-advanced. Please try again.`, 'error');
      DB.nextAdm = Math.max(DB.nextAdm || 1, gen.nextSeq + 1);
      return;
    }

    DB.nextAdm = gen.nextSeq;
  }

  // 4b. Student Photo Handling (Optional)
  let finalPhoto = '';
  if (eid) {
    const existingStudent = DB.students.find(s => s.id === parseInt(eid));
    finalPhoto = existingStudent ? (existingStudent.photo || '') : '';
  }

  if (pendingStudentPhotoAction && pendingStudentPhotoAction.type === 'remove') {
    if (eid && finalPhoto && window.electronAPI && typeof window.electronAPI.deleteStudentPhoto === 'function') {
      try {
        await window.electronAPI.deleteStudentPhoto(finalPhoto);
        studentPhotoCache.delete(finalPhoto);
      } catch (err) {
        console.warn('Failed to delete old student photo:', err);
      }
    }
    finalPhoto = '';
  } else if (pendingStudentPhotoAction && pendingStudentPhotoAction.type === 'set') {
    if (window.electronAPI && typeof window.electronAPI.saveStudentPhoto === 'function') {
      try {
        const photoRes = await window.electronAPI.saveStudentPhoto({
          sourcePath: pendingStudentPhotoAction.sourcePath,
          admNo: admVal,
          existingPhoto: eid ? finalPhoto : undefined
        });
        if (photoRes && photoRes.error) {
          toast(`Photo save failed: ${photoRes.error}`, 'error');
          return;
        }
        if (photoRes && photoRes.success && photoRes.filename) {
          if (finalPhoto) studentPhotoCache.delete(finalPhoto);
          finalPhoto = photoRes.filename;
          if (pendingStudentPhotoAction.previewDataUri) {
            studentPhotoCache.set(finalPhoto, pendingStudentPhotoAction.previewDataUri);
          }
        } else {
          toast('Failed to save student photo. Please try selecting the photo again.', 'error');
          return;
        }
      } catch (err) {
        console.error('Failed to save student photo:', err);
        toast('Failed to save student photo: ' + (err.message || 'Unknown error'), 'error');
        return;
      }
    }
  }

  // 5. Build Student Object
  const city = String(document.getElementById('s_city')?.value || '').trim();
  const state = String(document.getElementById('s_state')?.value || 'Uttar Pradesh').trim();
  const pincode = String(document.getElementById('s_pin')?.value || '').trim();
  const category = String(document.getElementById('s_cat')?.value || 'General').trim();
  const aadhar = String(document.getElementById('s_aadhar')?.value || '').trim();
  const penNo = String(document.getElementById('s_pen')?.value || '').trim();

  const studentObj = {
    id: eid ? parseInt(eid) : (DB.nextId++),
    name,
    father,
    mother,
    dob,
    gender,
    blood: document.getElementById('s_b')?.value || 'O+',
    phone,
    email: (document.getElementById('s_em')?.value || '').trim(),
    address,
    city,
    village: city,
    state,
    pincode,
    category,
    aadhar,
    penNo,
    admno: admVal,
    srNo: srNo || '',
    rollno,
    cls,
    section,
    admissionDate,
    session,
    status: document.getElementById('s_stat')?.value || 'Active',
    photo: finalPhoto || '',
    academicHistory: [],
    enrollments: []
  };

  if (eid) {
    const idx = DB.students.findIndex(s => s.id === parseInt(eid));
    if (idx >= 0) {
      studentObj.academicHistory = DB.students[idx].academicHistory || [];
      studentObj.enrollments = DB.students[idx].enrollments || [];
      // Guarantee admissionDate invariant
      studentObj.admissionDate = DB.students[idx].admissionDate || admissionDate;
      // Ensure enrollment for current session is synchronized
      let enr = studentObj.enrollments.find(e => e.session === session);
      if (enr) {
        enr.cls = cls;
        enr.section = section;
        enr.rollno = rollno;
        enr.status = studentObj.status;
      } else {
        studentObj.enrollments.push({
          session,
          cls,
          section,
          rollno,
          status: studentObj.status,
          enrolledAt: studentObj.admissionDate
        });
      }
      DB.students[idx] = Object.assign({}, DB.students[idx], studentObj);
      logActivity('Student Edited', `Updated profile for ${name} (Adm: ${admVal})`);
      toast(`Student "${name}" updated successfully!`);
    }
  } else {
    studentObj.enrollments = [{
      session,
      cls,
      section,
      rollno,
      status: studentObj.status,
      enrolledAt: admissionDate
    }];
    DB.students.push(studentObj);
    logActivity('Student Added', `Enrolled new student ${name} (Adm: ${admVal}) in ${clL(cls)}`);
    toast(`Student "${name}" added successfully!`);
  }

    saveDB(true);
    resetForm();
    showPage('students', null);
  } finally {
    isStudentSaving = false;
  }
}

function resetForm() {
  ['s_n','s_f','s_m','s_dob','s_ph','s_em','s_ad','s_city','s_pin','s_aadhar','s_pen','s_rn','s_srn','s_eid'].forEach(id => {
    const e = document.getElementById(id);
    if (e) e.value = '';
  });
  if (document.getElementById('s_g')) document.getElementById('s_g').value = 'Male';
  if (document.getElementById('s_b')) document.getElementById('s_b').value = 'O+';
  if (document.getElementById('s_cat')) document.getElementById('s_cat').value = 'General';
  if (document.getElementById('s_state')) document.getElementById('s_state').value = 'Uttar Pradesh';
  if (document.getElementById('s_stat')) document.getElementById('s_stat').value = 'Active';
  if (document.getElementById('s_cl')) document.getElementById('s_cl').value = '';
  populateStudentSections('', 'A');

  pendingStudentPhotoAction = null;
  currentEditingStudentPhoto = '';
  const prevImg = document.getElementById('s_photo_prev');
  const placeholder = document.getElementById('s_photo_placeholder');
  const removeBtn = document.getElementById('btnRemoveStudentPhoto');
  const statusTxt = document.getElementById('s_photo_status');
  if (prevImg) {
    prevImg.src = '';
    prevImg.style.display = 'none';
  }
  if (placeholder) placeholder.style.display = 'flex';
  if (removeBtn) removeBtn.style.display = 'none';
  if (statusTxt) statusTxt.textContent = 'No photo selected (Optional — Max 5 MB, JPG/JPEG/PNG/WebP)';

  const admDtEl = document.getElementById('s_admdt');
  if (admDtEl) admDtEl.value = getTodayLocalDate();

  const sessEl = document.getElementById('s_sess');
  if (sessEl) sessEl.value = getActiveAcademicSession();

  const anEl = document.getElementById('s_an');
  if (anEl) {
    const gen = generateNextUniqueAdmissionNumber();
    anEl.value = gen.admno;
  }

  const sftEl = document.getElementById('sft');
  if (sftEl) sftEl.textContent = 'Add New Student';

  const btnSave = document.getElementById('btnSaveStudent');
  if (btnSave) {
    btnSave.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M17 3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3zm3-10H5V5h10v4z"/></svg>Save Student`;
  }
}

function editSt(id) {
  const s = getStudentById(id) || DB.students.find(x => x.id === id);
  if (!s) return;
  showPage('addstudent', null);
  fillDDs();

  document.getElementById('sft').textContent = 'Edit Student — ' + s.name;
  const btnSave = document.getElementById('btnSaveStudent');
  if (btnSave) {
    btnSave.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M17 3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3zm3-10H5V5h10v4z"/></svg>Update Student`;
  }
  document.getElementById('s_eid').value = String(s.id);
  document.getElementById('s_n').value = s.name || '';
  document.getElementById('s_f').value = s.father || '';
  document.getElementById('s_m').value = s.mother || '';
  document.getElementById('s_dob').value = s.dob || '';
  document.getElementById('s_g').value = s.gender || 'Male';
  document.getElementById('s_b').value = s.blood || 'O+';
  document.getElementById('s_ph').value = s.phone || '';
  document.getElementById('s_em').value = s.email || '';
  document.getElementById('s_ad').value = s.address || '';
  if (document.getElementById('s_city')) document.getElementById('s_city').value = s.village || s.city || '';
  if (document.getElementById('s_state')) document.getElementById('s_state').value = s.state || 'Uttar Pradesh';
  if (document.getElementById('s_pin')) document.getElementById('s_pin').value = s.pincode || '';
  if (document.getElementById('s_cat')) document.getElementById('s_cat').value = s.category || 'General';
  if (document.getElementById('s_aadhar')) document.getElementById('s_aadhar').value = s.aadhar || '';
  if (document.getElementById('s_pen')) document.getElementById('s_pen').value = s.penNo || s.pen || '';

  // Preserved fields - read-only
  document.getElementById('s_an').value = s.admno || '';
  document.getElementById('s_srn').value = s.srNo || '';
  document.getElementById('s_admdt').value = s.admissionDate || '';
  document.getElementById('s_sess').value = s.session || (DB.settings.currentSession || '2026–27');

  document.getElementById('s_cl').value = s.cls || '';
  populateStudentSections(s.cls, s.section || 'A');
  document.getElementById('s_sec').value = s.section || 'A';
  document.getElementById('s_rn').value = s.rollno || '';
  document.getElementById('s_stat').value = s.status || 'Active';

  // Load student photo in edit form if present
  pendingStudentPhotoAction = null;
  currentEditingStudentPhoto = '';

  const cleanPhoto = (s.photo && typeof s.photo === 'string' && s.photo.trim() !== '' && s.photo.trim() !== 'null' && s.photo.trim() !== 'undefined') ? s.photo.trim() : '';

  const prevImg = document.getElementById('s_photo_prev');
  const placeholder = document.getElementById('s_photo_placeholder');
  const removeBtn = document.getElementById('btnRemoveStudentPhoto');
  const statusTxt = document.getElementById('s_photo_status');

  if (cleanPhoto) {
    currentEditingStudentPhoto = cleanPhoto;
    if (placeholder) placeholder.style.display = 'none';
    if (prevImg) {
      prevImg.src = '';
      prevImg.style.display = 'none';
    }
    if (removeBtn) removeBtn.style.display = 'none';
    if (statusTxt) statusTxt.textContent = 'Loading photo...';

    resolveStudentPhotoUrl(cleanPhoto).then(uri => {
      if (currentEditingStudentPhoto === cleanPhoto && !pendingStudentPhotoAction) {
        if (uri && prevImg) {
          prevImg.src = uri;
          prevImg.style.display = 'block';
          if (placeholder) placeholder.style.display = 'none';
          if (removeBtn) removeBtn.style.display = 'inline-flex';
          if (statusTxt) statusTxt.textContent = `Current photo: ${cleanPhoto}`;
        } else {
          currentEditingStudentPhoto = '';
          if (prevImg) {
            prevImg.src = '';
            prevImg.style.display = 'none';
          }
          if (placeholder) placeholder.style.display = 'flex';
          if (removeBtn) removeBtn.style.display = 'none';
          if (statusTxt) statusTxt.textContent = 'No photo attached (Missing photo file)';
        }
      }
    });
  } else {
    currentEditingStudentPhoto = '';
    if (prevImg) {
      prevImg.src = '';
      prevImg.style.display = 'none';
    }
    if (placeholder) placeholder.style.display = 'flex';
    if (removeBtn) removeBtn.style.display = 'none';
    if (statusTxt) statusTxt.textContent = 'No photo selected (Optional - Max 5 MB, JPG/JPEG/PNG/WebP)';
  }
}

function delSt(id) {
  const s = getStudentById(id) || DB.students.find(x => x.id === id);
  if (!s) return;

  // Check if financial history exists
  let hasFinancialHistory = false;
  Object.keys(DB.fees || {}).forEach(k => {
    if (k.startsWith(s.id + '_')) {
      const arr = DB.fees[k];
      if (Array.isArray(arr) && arr.some(f => f.paid || (f.partialPaid && f.partialPaid > 0))) hasFinancialHistory = true;
    }
  });
  if (!hasFinancialHistory && Array.isArray(DB.payments)) {
    hasFinancialHistory = DB.payments.some(p => !p.reversed && (p.studentId === s.id || String(p.admno) === String(s.admno)));
  }

  if (hasFinancialHistory) {
    if (confirm(`Student "${s.name}" has recorded financial payment history and cannot be permanently destroyed without losing audit trails.\n\nWould you like to mark this student as "Inactive / Archived" instead?`)) {
      s.status = 'Inactive';
      saveDB(true);
      renderSt();
      logActivity('Student Archived', `Student ${s.name} (Adm: ${s.admno}) status changed to Inactive due to existing financial history.`);
      toast(`Student "${s.name}" archived as Inactive`, 'warning');
    }
    return;
  }

  if (confirm(`Are you sure you want to delete student "${s.name}" (Adm: ${s.admno})? This action cannot be undone.`)) {
    if (s.photo && window.electronAPI && typeof window.electronAPI.deleteStudentPhoto === 'function') {
      window.electronAPI.deleteStudentPhoto(s.photo).catch(err => console.warn('Photo cleanup error:', err));
    }
    DB.students = DB.students.filter(x => x.id !== id);
    saveDB(true);
    renderSt();
    logActivity('Student Deleted', `Deleted student record for ${s.name} (Adm: ${s.admno})`);
    toast(`Student "${s.name}" deleted`, 'warning');
  }
}

function openFeeLedgerForStudent(studentId) {
  closeM('profM');
  const s = getStudentById(studentId) || (DB.students || []).find(x => x.id === Number(studentId));
  if (!s) {
    toast('Student record could not be found.', 'error');
    return;
  }

  showPage('fees', null);

  // Set class filter to student's class
  const clEl = document.getElementById('fe_cl');
  if (clEl) {
    clEl.value = s.cls || '';
  }
  loadFeSt();

  // Ensure the student exists as an option in fe_st and select it
  const stEl = document.getElementById('fe_st');
  if (stEl) {
    let opt = Array.from(stEl.options).find(o => o.value === String(s.id));
    if (!opt) {
      opt = document.createElement('option');
      opt.value = String(s.id);
      opt.textContent = `${s.name} (Adm: ${s.admno}${s.cls ? ' · Class ' + clL(s.cls) : ''}${s.session ? ' · ' + s.session : ''})`;
      stEl.appendChild(opt);
    }
    stEl.value = String(s.id);
  }

  curFSid = s.id;

  // Sync year dropdown to student's session start year
  if (s.session) {
    const [stY] = parseSessionYears(s.session);
    const yrEl = document.getElementById('fe_yr');
    if (yrEl && stY) {
      const curY = parseInt(yrEl.value);
      if (curY !== stY && curY !== (stY + 1)) {
        yrEl.value = stY;
      }
    }
  }

  renderFeD();
}

function viewProf(id) {
  const s = getStudentById(id) || DB.students.find(x => x.id === id);
  if (!s) return;

  // Financial summary for student using O(1) indexed fees
  ensurePerformanceIndices();
  let totFees = 0, totPaid = 0;
  const studentFeeEntries = _idxFeesByStudent.get(s.id) || [];
  studentFeeEntries.forEach(({ arr }) => {
    arr.forEach(f => {
      if (f.enabled !== false) {
        totFees += (Number(f.amount) || 0);
        if (f.paid) totPaid += (Number(f.amount) || 0);
      }
    });
  });
  const outstandingDue = Math.max(0, totFees - totPaid);

  const statusText = s.status || 'Active';
  const isActive = statusText.toLowerCase() === 'active';
  const isLeft = statusText.toLowerCase().includes('left');
  const statusColor = isActive ? '#16a34a' : (isLeft ? '#dc2626' : '#ea580c');
  const statusBg = isActive ? '#dcfce7' : (isLeft ? '#fee2e2' : '#ffedd5');
  const statusBorder = isActive ? '#86efac' : (isLeft ? '#fca5a5' : '#fed7aa');
  const statusIcon = isActive ? '✔' : '●';

  const classLabel = clL(s.cls);
  const sectionLabel = s.section || 'A';
  const sessionText = s.session || '2026-27';
  const dVal = (val) => (val !== undefined && val !== null && String(val).trim() !== '' && String(val).trim() !== 'null' && String(val).trim() !== 'undefined') ? escapeHtml(String(val).trim()) : '—';
  const cleanPhoto = (s.photo && typeof s.photo === 'string' && s.photo.trim() !== '' && s.photo.trim() !== 'null' && s.photo.trim() !== 'undefined') ? s.photo.trim() : '';

  document.getElementById('profB').innerHTML = `
    <!-- Top Section: Left Large Photo + Right Red Gradient Identity Banner -->
    <div class="prof-header-section">
      <div class="prof-photo-box">
        <div id="profAvatarPlaceholder" class="prof-photo-placeholder">
          <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
            <circle cx="12" cy="7" r="4"></circle>
          </svg>
          <span style="font-size:12px;font-weight:700;margin-top:6px;color:#94a3b8;letter-spacing:0.3px;">No Photo</span>
        </div>
        <img id="profAvatarImg" class="prof-photo-img" src="" alt="${escapeHtml(s.name)}" style="display:none;">
      </div>

      <div class="prof-identity-banner">
        <div class="prof-identity-top">
          <div class="prof-identity-name-wrap">
            <h2 class="prof-identity-name" title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</h2>
            <div class="prof-identity-class">${escapeHtml(classLabel)} – Section ${escapeHtml(sectionLabel)}</div>
          </div>
          <div class="prof-status-pill-top">
            <span style="color:${statusColor}">${statusIcon}</span>
            <span>${escapeHtml(statusText)}</span>
          </div>
        </div>

        <div class="prof-identity-meta-row1">
          <span>Admission No: <strong>${dVal(s.admno)}</strong></span>
          <span class="prof-meta-sep">|</span>
          <span>SR No: <strong>${dVal(s.srNo)}</strong></span>
          <span class="prof-meta-sep">|</span>
          <span>Roll No: <strong>${dVal(s.rollno)}</strong></span>
        </div>
        <div class="prof-identity-meta-row2">
          <span>Father's Name: <strong>${dVal(s.father)}</strong></span>
          <span class="prof-meta-sep">|</span>
          <span>Mother's Name: <strong>${dVal(s.mother)}</strong></span>
        </div>
      </div>
    </div>

    <!-- 2-Column Information Cards Grid -->
    <div class="prof-cards-grid">
      <!-- Card 1: Personal Information (Green) -->
      <div class="prof-card prof-card-green">
        <div class="prof-card-head">
          <div class="prof-card-icon-badge" style="background:#22c55e;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/>
            </svg>
          </div>
          <span class="prof-card-title">Personal Information</span>
        </div>
        <div class="prof-row"><span class="prof-row-lbl">Date of Birth</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.dob)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Gender</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.gender)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Blood Group</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.blood)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Category</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.category)}</span></div>
      </div>

      <!-- Card 2: Academic Information (Blue) -->
      <div class="prof-card prof-card-blue">
        <div class="prof-card-head">
          <div class="prof-card-icon-badge" style="background:#3b82f6;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M5 13.18v4L12 21l7-3.82v-4L12 17l-7-3.82zM12 3L1 9l11 6 9-4.91V17h2V9L12 3z"/>
            </svg>
          </div>
          <span class="prof-card-title">Academic Information</span>
        </div>
        <div class="prof-row"><span class="prof-row-lbl">Academic Session</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(sessionText)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Class</span><span class="prof-row-colon">:</span><span class="prof-row-val">${escapeHtml(classLabel)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Section</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(sectionLabel)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Admission Date</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.admissionDate)}</span></div>
      </div>

      <!-- Card 3: Address Information (Pink) -->
      <div class="prof-card prof-card-pink">
        <div class="prof-card-head">
          <div class="prof-card-icon-badge" style="background:#f43f5e;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/>
            </svg>
          </div>
          <span class="prof-card-title">Address Information</span>
        </div>
        <div class="prof-row"><span class="prof-row-lbl">Address</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.address)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Village</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.village || s.city)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Pincode</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.pincode)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">State</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.state || 'Uttar Pradesh')}</span></div>
      </div>

      <!-- Card 4: Contact Information (Yellow) -->
      <div class="prof-card prof-card-yellow">
        <div class="prof-card-head">
          <div class="prof-card-icon-badge" style="background:#f59e0b;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M20.01 15.38c-1.23 0-2.42-.2-3.53-.56a.977.977 0 0 0-1.01.24l-2.2 2.2a15.053 15.053 0 0 1-6.59-6.59l2.2-2.21a.96.96 0 0 0 .25-1.01A11.36 11.36 0 0 1 8.5 3.99c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1 0 9.39 7.61 17 17 17 .55 0 1-.45 1-1v-3.5c0-.55-.45-1-.99-1.11z"/>
            </svg>
          </div>
          <span class="prof-card-title">Contact Information</span>
        </div>
        <div class="prof-row"><span class="prof-row-lbl">Contact Phone</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.phone)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Email</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.email)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">Aadhar No.</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.aadhar)}</span></div>
        <div class="prof-row"><span class="prof-row-lbl">PEN No.</span><span class="prof-row-colon">:</span><span class="prof-row-val">${dVal(s.penNo)}</span></div>
      </div>

      <!-- Card 5: Current Status (Purple) -->
      <div class="prof-card prof-card-purple">
        <div class="prof-card-head">
          <div class="prof-card-icon-badge" style="background:#8b5cf6;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline>
            </svg>
          </div>
          <span class="prof-card-title">Current Status</span>
        </div>
        <div class="prof-row" style="margin-top:2px;">
          <span class="prof-row-lbl">Status</span>
          <span class="prof-row-colon">:</span>
          <span class="prof-row-val">
            <span class="prof-status-pill-card" style="background:${statusBg};color:${statusColor};border:1px solid ${statusBorder};">
              <span style="color:${statusColor};font-size:12px;">${statusIcon}</span> ${escapeHtml(statusText)}
            </span>
          </span>
        </div>
      </div>

      <!-- Card 6: Fee Summary (Purple) -->
      <div class="prof-card prof-card-purple">
        <div class="prof-card-head">
          <div class="prof-card-icon-badge" style="background:#8b5cf6;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2C6.48 2 2 4.02 2 6.5s4.48 4.5 10 4.5 10-2.02 10-4.5S17.52 2 12 2zm0 6.5c-3.87 0-7-1.12-7-2.5s3.13-2.5 7-2.5 7 1.12 7 2.5-3.13 2.5-7 2.5zm0 3c-4.42 0-8-1.57-8-3.5V11c0 2.21 3.58 4 8 4s8-1.79 8-4V8c0 1.93-3.58 3.5-8 3.5zm0 5c-4.42 0-8-1.57-8-3.5V16c0 2.21 3.58 4 8 4s8-1.79 8-4v-2.5c0 1.93-3.58 3.5-8 3.5z"/>
            </svg>
          </div>
          <span class="prof-card-title">Fee Summary (Session: ${dVal(sessionText)})</span>
        </div>
        <div class="prof-fee-boxes-grid">
          <div class="prof-fee-box billed">
            <div class="prof-fee-lbl">Total Fees Billed</div>
            <div class="prof-fee-val">₹${totFees.toLocaleString('en-IN')}</div>
          </div>
          <div class="prof-fee-box paid">
            <div class="prof-fee-lbl">Total Fees Paid</div>
            <div class="prof-fee-val">₹${totPaid.toLocaleString('en-IN')}</div>
          </div>
          <div class="prof-fee-box due">
            <div class="prof-fee-lbl">Outstanding Due</div>
            <div class="prof-fee-val">₹${outstandingDue.toLocaleString('en-IN')}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- Bottom Actions Row -->
    <div class="prof-actions-row">
      <button class="prof-btn-edit" onclick="editSt(${id});closeM('profM')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>
        </svg>
        <span>Edit Profile</span>
      </button>
      <button class="prof-btn-ledger" onclick="openFeeLedgerForStudent(${id})">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          <path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V5h14v14zM7 10h10v2H7zm0-3h10v2H7zm0 6h7v2H7z"/>
        </svg>
        <span>View Fee Ledger</span>
      </button>
    </div>`;

  if (cleanPhoto) {
    resolveStudentPhotoUrl(cleanPhoto).then(uri => {
      const img = document.getElementById('profAvatarImg');
      const placeholder = document.getElementById('profAvatarPlaceholder');
      if (uri && img) {
        img.src = uri;
        img.style.display = 'block';
        if (placeholder) placeholder.style.display = 'none';
      } else {
        if (img) img.style.display = 'none';
        if (placeholder) placeholder.style.display = 'flex';
      }
    });
  }
  openM('profM');
}

function pf(label, val) {
  return `<div style="background:var(--bg);border-radius:7px;padding:8px 12px">
    <div style="font-size:10.5px;color:var(--txt2);margin-bottom:2px">${label}</div>
    <div style="font-weight:600;font-size:12.5px">${val}</div>
  </div>`;
}

// ============================================================
// 3. CLASS AND SECTION MANAGEMENT
// ============================================================
function renderClasses() {
  const list = document.getElementById('clsList');
  if (!list) return;
  list.innerHTML = '';
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const activeStudents = getActiveStudents(curSess);
  CLASSES.forEach(c => {
    const studentCount = activeStudents.filter(s => s.cls === c).length;
    const btn = document.createElement('button');
    btn.className = 'btn ' + (selClassForSections === c ? 'bp' : 'bo');
    btn.style.cssText = 'width:100%;justify-content:space-between;font-size:12.5px;margin-bottom:3px';
    btn.innerHTML = `<span>${clL(c)}</span><span class="chip ${selClassForSections === c ? 'cg' : 'cb2'}">${studentCount} students</span>`;
    btn.onclick = () => {
      selClassForSections = c;
      renderClasses();
      renderClassSectionsDetail();
    };
    list.appendChild(btn);
  });
  renderClassSectionsDetail();
}

function renderClassSectionsDetail() {
  const c = selClassForSections || 'NC';
  const title = document.getElementById('secClsT');
  if (title) title.textContent = clL(c) + ' - Sections & Record';

  const sections = (DB.classSections && DB.classSections[c]) ? DB.classSections[c] : [];
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const classStudents = getActiveStudents(curSess).filter(s => s.cls === c);
  const body = document.getElementById('classDetailBody');
  if (!body) return;

  const sectionRows = sections.map((sec, i) => {
    const secCount = classStudents.filter(s => s.section === sec.name).length;
    return `<tr>
      <td><strong>Section ${sec.name}</strong></td>
      <td>${sec.teacher || '<span style="color:var(--txt2)">Unassigned</span>'}</td>
      <td><span class="chip cg">${secCount} Students</span></td>
      <td>
        <button class="btn bo bsm" onclick="editSection(${i})">✏ Edit Teacher</button>
        <button class="btn bd bsm" onclick="deleteSection(${i})">🗑 Delete</button>
      </td>
    </tr>`;
  }).join('');

  body.innerHTML = `
    <div style="margin-bottom:14px">
      <div style="font-size:12px;color:var(--txt2);margin-bottom:6px">Sections for ${clL(c)} (Teacher assignments are for school record):</div>
      <div class="tw"><table>
        <thead><tr><th>Section</th><th>Class Teacher</th><th>Student Count</th><th>Actions</th></tr></thead>
        <tbody>${sectionRows || '<tr><td colspan="4" class="empty">No sections configured for this class</td></tr>'}</tbody>
      </table></div>
    </div>
    <div style="margin-top:16px;border-top:1px solid var(--bdr);padding-top:14px">
      <div style="font-weight:600;font-size:13px;margin-bottom:8px">Enrolled Students in ${clL(c)} (${classStudents.length} total)</div>
      <div class="tw"><table>
        <thead><tr><th>Adm No</th><th>Name</th><th>Section</th><th>Roll No</th><th>Father</th><th>Phone</th></tr></thead>
        <tbody>${classStudents.length ? classStudents.map(s => `<tr>
          <td><span class="chip cb2">${s.admno}</span></td>
          <td><strong>${s.name}</strong></td>
          <td>${s.section || 'A'}</td>
          <td>${s.rollno || '–'}</td>
          <td>${s.father}</td>
          <td>${s.phone}</td>
        </tr>`).join('') : '<tr><td colspan="6" class="empty">No students enrolled in this class</td></tr>'}</tbody>
      </table></div>
    </div>`;
}

function openAddSecModal() {
  document.getElementById('secMTitle').textContent = 'Add Section for ' + clL(selClassForSections);
  document.getElementById('sec_name').value = '';
  document.getElementById('sec_teacher').value = '';
  document.getElementById('sec_edit_idx').value = '-1';
  openM('secM');
}

function editSection(i) {
  const c = selClassForSections;
  const sec = DB.classSections[c][i];
  if (!sec) return;
  document.getElementById('secMTitle').textContent = 'Edit Section ' + sec.name + ' (' + clL(c) + ')';
  document.getElementById('sec_name').value = sec.name;
  document.getElementById('sec_teacher').value = sec.teacher || '';
  document.getElementById('sec_edit_idx').value = i;
  openM('secM');
}

function saveSection() {
  const c = selClassForSections;
  const name = document.getElementById('sec_name').value.trim().toUpperCase();
  const teacher = document.getElementById('sec_teacher').value.trim();
  const editIdx = parseInt(document.getElementById('sec_edit_idx').value);

  if (!name) {
    toast('Section name is required (e.g. A, B)', 'error');
    return;
  }

  if (!DB.classSections[c]) DB.classSections[c] = [];

  if (editIdx >= 0) {
    DB.classSections[c][editIdx].name = name;
    DB.classSections[c][editIdx].teacher = teacher;
  } else {
    if (DB.classSections[c].some(s => s.name === name)) {
      toast(`Section "${name}" already exists for this class!`, 'error');
      return;
    }
    DB.classSections[c].push({ name, teacher });
  }

  saveDB(true);
  closeM('secM');
  renderClassSectionsDetail();
  logActivity('Section Configured', `Saved section ${name} for ${clL(c)} (Teacher: ${teacher || 'None'})`);
  toast('Section saved successfully!');
}

function deleteSection(i) {
  const c = selClassForSections;
  const sec = DB.classSections[c][i];
  if (!sec) return;

  // Check if safe to delete (any students currently assigned)
  const assigned = (DB.students || []).filter(s => s.cls === c && s.section === sec.name);
  if (assigned.length > 0) {
    toast(`Cannot delete Section ${sec.name}: ${assigned.length} students currently assigned! Please reassign them first.`, 'error');
    return;
  }

  if (confirm(`Delete Section ${sec.name} for ${clL(c)}?`)) {
    DB.classSections[c].splice(i, 1);
    saveDB(true);
    renderClassSectionsDetail();
    logActivity('Section Deleted', `Deleted section ${sec.name} from ${clL(c)}`);
    toast('Section deleted', 'warning');
  }
}

// ============================================================
// 4. ACADEMIC SESSIONS & PROMOTION
// ============================================================
let curBulkPromotionAction = null;

function getSessionDates(sess) {
  if (!sess) return { startDate: '', endDate: '' };
  if (sess.startDate && sess.endDate) {
    return { startDate: sess.startDate, endDate: sess.endDate };
  }
  const [startY, endY] = parseSessionYears(sess.name);
  const start = `${startY}-04-01`;
  const end = `${endY}-03-31`;
  if (!sess.startDate) sess.startDate = start;
  if (!sess.endDate) sess.endDate = end;
  return { startDate: start, endDate: end };
}

function getSessionStatus(sess, todayStr = null) {
  const t = todayStr || new Date().toISOString().split('T')[0];
  const { startDate, endDate } = getSessionDates(sess);
  if (!startDate || !endDate) return 'Completed/Archived';
  if (t >= startDate && t <= endDate) {
    return 'Current';
  } else if (t < startDate) {
    return 'Upcoming';
  } else {
    return 'Completed/Archived';
  }
}

function determineActiveAcademicSession(customDate = null) {
  if (!DB.sessions || !DB.sessions.length) {
    if (!DB.sessions) DB.sessions = [];
    DB.sessions.push({
      name: '2026–27',
      startDate: '2026-04-01',
      endDate: '2027-03-31',
      active: true,
      createdAt: new Date().toISOString()
    });
  }

  // Ensure all sessions have valid dates
  DB.sessions.forEach(s => getSessionDates(s));

  const todayStr = customDate || new Date().toISOString().split('T')[0];
  
  // Check for session date overlaps or ambiguity
  let hasOverlap = false;
  let overlapReason = '';
  for (let i = 0; i < DB.sessions.length; i++) {
    for (let j = i + 1; j < DB.sessions.length; j++) {
      const s1 = DB.sessions[i];
      const s2 = DB.sessions[j];
      const d1 = getSessionDates(s1);
      const d2 = getSessionDates(s2);
      if (!d1.startDate || !d1.endDate || !d2.startDate || !d2.endDate) {
        hasOverlap = true;
        overlapReason = `Missing dates for session ${!d1.startDate ? s1.name : s2.name}.`;
        break;
      }
      if (d1.startDate <= d2.endDate && d2.startDate <= d1.endDate) {
        hasOverlap = true;
        overlapReason = `Date overlap detected between ${s1.name} (${d1.startDate} to ${d1.endDate}) and ${s2.name} (${d2.startDate} to ${d2.endDate}).`;
        break;
      }
    }
    if (hasOverlap) break;
  }

  let activeSessionName = null;
  let ambiguityWarning = null;

  if (hasOverlap) {
    ambiguityWarning = `Warning: ${overlapReason} Please review and correct session dates in Settings.`;
    activeSessionName = (DB.settings && DB.settings.currentSession) || DB.sessions[0].name;
  } else {
    // Find session whose date range includes today
    const currentSessions = DB.sessions.filter(s => {
      const { startDate, endDate } = getSessionDates(s);
      return todayStr >= startDate && todayStr <= endDate;
    });

    if (currentSessions.length === 1) {
      activeSessionName = currentSessions[0].name;
    } else if (currentSessions.length === 0) {
      const existing = (DB.settings && DB.settings.currentSession) && DB.sessions.find(s => s.name === DB.settings.currentSession);
      if (existing) {
        activeSessionName = existing.name;
      } else {
        const pastSessions = DB.sessions.filter(s => getSessionDates(s).endDate < todayStr);
        if (pastSessions.length > 0) {
          pastSessions.sort((a, b) => getSessionDates(b).endDate.localeCompare(getSessionDates(a).endDate));
          activeSessionName = pastSessions[0].name;
        } else {
          activeSessionName = DB.sessions[0].name;
        }
      }
    }
  }

  if (activeSessionName) {
    if (!DB.settings) DB.settings = {};
    DB.settings.currentSession = activeSessionName;
    DB.sessions.forEach(s => {
      s.active = (s.name === activeSessionName);
    });
  }

  return { activeSessionName, ambiguityWarning };
}

function getNextAcademicSession(curSessName = null) {
  const cur = curSessName || (DB.settings && DB.settings.currentSession) || '2026–27';
  const [curStartY] = parseSessionYears(cur);
  const nextStartY = curStartY + 1;
  const target = (DB.sessions || []).find(s => {
    const [stY] = parseSessionYears(s.name);
    return stY === nextStartY;
  });
  return target ? target.name : null;
}

function getNextClass(cls) {
  const idx = CLASSES.indexOf(String(cls));
  if (idx === -1) return null;
  if (idx === CLASSES.length - 1) return null; // Terminal class (Class 12)
  return CLASSES[idx + 1];
}

function autoPopulateSessionDates(name) {
  if (!name) return;
  const [startY, endY] = parseSessionYears(name);
  const startEl = document.getElementById('new_sess_start');
  const endEl = document.getElementById('new_sess_end');
  if (startEl && startY) startEl.value = `${startY}-04-01`;
  if (endEl && endY) endEl.value = `${endY}-03-31`;
}

function openAddSessionModal() {
  const cur = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [curStartY] = parseSessionYears(cur);
  const nextStart = curStartY + 1;
  const nextEnd = String(curStartY + 2).slice(-2);
  const defName = `${nextStart}–${nextEnd}`;
  document.getElementById('new_sess_name').value = defName;
  autoPopulateSessionDates(defName);
  openM('sessM');
}

function saveNewSession() {
  const name = document.getElementById('new_sess_name').value.trim();
  const start = document.getElementById('new_sess_start')?.value;
  const end = document.getElementById('new_sess_end')?.value;

  if (!name) {
    toast('Session name required (e.g. 2027–28)', 'error');
    return;
  }
  if (!start || !end) {
    toast('Both session start date and end date are required!', 'error');
    return;
  }
  if (start >= end) {
    toast('Session start date must be before end date!', 'error');
    return;
  }

  if (!DB.sessions) DB.sessions = [];
  if (DB.sessions.some(s => s.name === name)) {
    toast('Session with this name already exists!', 'error');
    return;
  }

  // Create new session without manual activation (determined automatically based on dates)
  DB.sessions.push({
    name,
    startDate: start,
    endDate: end,
    active: false,
    createdAt: new Date().toISOString()
  });

  // Automatically determine active session based on dates
  determineActiveAcademicSession();

  saveDB(true);
  closeM('sessM');
  applyBranding();
  renderSessions();
  logActivity('Session Created', `Created academic session ${name} (${start} to ${end})`);
  toast(`Academic Session "${name}" created successfully!`);
}

function renderSessions() {
  fillDDs();
  const tb = document.getElementById('sessTb');
  if (!tb) return;

  const { activeSessionName, ambiguityWarning } = determineActiveAcademicSession();
  const sessions = DB.sessions || [];
  const todayStr = new Date().toISOString().split('T')[0];

  const alertEl = document.getElementById('sessAmbiguityAlert');
  if (alertEl) {
    if (ambiguityWarning) {
      alertEl.innerHTML = `<div style="background:#fdecea;border:1px solid #f5c6cb;color:#721c24;padding:8px 12px;border-radius:6px;font-size:12px;margin-bottom:10px">${ambiguityWarning}</div>`;
      alertEl.style.display = 'block';
    } else {
      alertEl.innerHTML = '';
      alertEl.style.display = 'none';
    }
  }

  tb.innerHTML = sessions.map(sess => {
    const { startDate, endDate } = getSessionDates(sess);
    const isCur = (sess.name === activeSessionName);
    const status = isCur ? 'Current' : getSessionStatus(sess, todayStr);
    const count = getActiveStudentCount(sess.name);

    let chipClass = 'cgr';
    if (status === 'Current') chipClass = 'cg';
    else if (status === 'Upcoming') chipClass = 'cb2';

    const dateRangeStr = (startDate && endDate)
      ? `${startDate.split('-').reverse().join('/')} – ${endDate.split('-').reverse().join('/')}`
      : '–';

    return `<tr>
      <td><strong>${sess.name}</strong></td>
      <td style="font-size:11.5px;color:var(--txt2);white-space:nowrap">${dateRangeStr}</td>
      <td><span class="chip ${chipClass}">${status}</span></td>
      <td>${count} Students</td>
      <td>
        ${isCur
          ? '<span style="font-size:11.5px;font-weight:700;color:var(--grn)">✓ Active</span>'
          : `<span style="font-size:11px;color:var(--txt2)">${status}</span>`}
      </td>
    </tr>`;
  }).join('');

  // Update promotion section headers and indicators
  const nextSess = getNextAcademicSession(activeSessionName);
  const srcLbl = document.getElementById('prm_src_sess_lbl');
  const destLbl = document.getElementById('prm_dest_sess_lbl');
  const missingAlert = document.getElementById('prm_missing_dest_alert');
  const btnPromote = document.getElementById('btn_bulk_promote');
  const btnRepeat = document.getElementById('btn_bulk_repeat');

  if (srcLbl) srcLbl.textContent = `${activeSessionName} (Current)`;
  if (destLbl) {
    if (nextSess) {
      destLbl.textContent = `${nextSess} (Next)`;
      destLbl.className = 'chip cb2';
    } else {
      const [curStartY] = parseSessionYears(activeSessionName);
      destLbl.textContent = `Not Configured (${curStartY + 1}–${String(curStartY + 2).slice(-2)})`;
      destLbl.className = 'chip cr';
    }
  }

  if (missingAlert) {
    if (!nextSess) {
      const [curStartY] = parseSessionYears(activeSessionName);
      missingAlert.innerHTML = `⚠️ <strong>Next Academic Session Not Configured:</strong> Session ${curStartY + 1}–${String(curStartY + 2).slice(-2)} must be created first before promoting students to the next session. Click <strong>+ New Session</strong> above to add it.`;
      missingAlert.style.display = 'block';
      if (btnPromote) btnPromote.disabled = true;
      if (btnRepeat) btnRepeat.disabled = true;
    } else {
      missingAlert.style.display = 'none';
      if (btnPromote) btnPromote.disabled = false;
      if (btnRepeat) btnRepeat.disabled = false;
    }
  }

  // Populate source classes in promotion dropdown if not done
  const fromClsEl = document.getElementById('prm_from_cls');
  if (fromClsEl && (!fromClsEl.options || fromClsEl.options.length <= 1)) {
    fromClsEl.innerHTML = '<option value="">-- Select Source Class --</option>' +
      CLASSES.map(c => `<option value="${c}">${clL(c)}</option>`).join('');
  }

  renderPromotionStudents();
}

function onPromotionClassChange() {
  const fromCls = document.getElementById('prm_from_cls')?.value;
  const progText = document.getElementById('prm_prog_text');
  const activeSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const nextSess = getNextAcademicSession(activeSess) || '(Next Session Not Configured)';

  if (!fromCls) {
    if (progText) progText.textContent = 'Select a class above';
  } else {
    const nextCls = getNextClass(fromCls);
    if (nextCls) {
      if (progText) progText.innerHTML = `<strong>${clL(fromCls)}</strong> (${activeSess}) ➔ <strong style="color:var(--grn)">${clL(nextCls)}</strong> (${nextSess})`;
    } else {
      if (progText) progText.innerHTML = `<strong>${clL(fromCls)}</strong> (${activeSess}) ➔ <strong style="color:var(--red)">Terminal Class (Class 12 Alumni / School Left / Repeat)</strong>`;
    }
  }
  renderPromotionStudents();
}

function renderPromotionStudents() {
  const tb = document.getElementById('prmStudentsTb');
  if (!tb) return;

  const fromCls = document.getElementById('prm_from_cls')?.value;
  const secFilter = document.getElementById('prm_filter_sec')?.value;
  const activeSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const nextSess = getNextAcademicSession(activeSess);

  if (!fromCls) {
    tb.innerHTML = '<tr><td colspan="8" class="empty" style="padding:24px">Select a source class above to view and promote students.</td></tr>';
    updatePromotionSelectionCount();
    return;
  }

  let students = (DB.students || []).filter(s => s.cls === fromCls);
  if (secFilter) {
    students = students.filter(s => (s.section || 'A') === secFilter);
  }

  if (!students.length) {
    tb.innerHTML = `<tr><td colspan="8" class="empty" style="padding:24px">No students enrolled in ${clL(fromCls)}${secFilter ? ' (Section ' + secFilter + ')' : ''}.</td></tr>`;
    updatePromotionSelectionCount();
    return;
  }

  const nextCls = getNextClass(fromCls);

  tb.innerHTML = students.map(s => {
    const isLeft = !isStudentActive(s);
    const isAlreadyTargetSess = nextSess && (s.session === nextSess);
    const isEligible = !isLeft && !isAlreadyTargetSess;

    let targetDesc = '';
    if (isLeft) {
      targetDesc = `<span class="chip cgr">${s.status} (Not Eligible)</span>`;
    } else if (isAlreadyTargetSess) {
      targetDesc = `<span class="chip cg">Already in ${nextSess}</span>`;
    } else if (nextCls) {
      targetDesc = `<span style="color:var(--grn);font-weight:600">${clL(nextCls)} (${s.section || 'A'}) in ${nextSess || 'Next Session'}</span>`;
    } else {
      targetDesc = `<span style="color:#e67e22;font-weight:600">Class 12 Terminal (Alumni / Repeat)</span>`;
    }

    const statusBadge = isLeft
      ? `<span class="chip cr">${s.status}</span>`
      : `<span class="chip cg">Active</span>`;

    return `<tr style="${isLeft ? 'background:#f9f9f9;opacity:0.75' : ''}">
      <td style="text-align:center">
        <input type="checkbox" class="prm_st_check" data-sid="${s.id}" ${isEligible ? '' : 'disabled'} onchange="updatePromotionSelectionCount()">
      </td>
      <td style="text-align:center"><span class="chip cb2">${s.admno}</span></td>
      <td><strong>${s.name}</strong></td>
      <td>${s.father || '–'}</td>
      <td style="text-align:center">${clL(s.cls)} (${s.section || 'A'})</td>
      <td style="text-align:center">${s.session || activeSess}</td>
      <td style="text-align:center">${statusBadge}</td>
      <td>${targetDesc}</td>
    </tr>`;
  }).join('');

  updatePromotionSelectionCount();
}

function updatePromotionSelectionCount() {
  const checkboxes = document.querySelectorAll('.prm_st_check:checked');
  const totalCheckable = document.querySelectorAll('.prm_st_check:not(:disabled)');
  const badge = document.getElementById('prm_selected_count_badge');
  const thCb = document.getElementById('prm_th_select_all');

  if (badge) {
    badge.textContent = `Selected: ${checkboxes.length} / ${totalCheckable.length}`;
  }
  if (thCb) {
    thCb.checked = (totalCheckable.length > 0 && checkboxes.length === totalCheckable.length);
  }
}

function selectAllEligiblePromotionStudents() {
  const checkboxes = document.querySelectorAll('.prm_st_check:not(:disabled)');
  checkboxes.forEach(cb => { cb.checked = true; });
  updatePromotionSelectionCount();
}

function deselectAllPromotionStudents() {
  const checkboxes = document.querySelectorAll('.prm_st_check');
  checkboxes.forEach(cb => { cb.checked = false; });
  updatePromotionSelectionCount();
}

function toggleSelectAllTh(th) {
  if (th.checked) {
    selectAllEligiblePromotionStudents();
  } else {
    deselectAllPromotionStudents();
  }
}

function executeBulkAction(actionType) {
  const activeSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const nextSess = getNextAcademicSession(activeSess);
  const fromCls = document.getElementById('prm_from_cls')?.value;

  if (!fromCls) {
    toast('Please select a source class first!', 'warning');
    return;
  }

  // Check next session for promote and repeat
  if ((actionType === 'promote' || actionType === 'repeat') && !nextSess) {
    const [curStartY] = parseSessionYears(activeSess);
    toast(`Next academic session (${curStartY + 1}–${String(curStartY + 2).slice(-2)}) is not configured. Please create it first.`, 'error');
    return;
  }

  const selectedBoxes = Array.from(document.querySelectorAll('.prm_st_check:checked'));
  if (!selectedBoxes.length) {
    toast('Please select at least one student using the checkboxes!', 'warning');
    return;
  }

  const selectedIds = selectedBoxes.map(b => b.getAttribute('data-sid'));
  const selectedStudents = (DB.students || []).filter(s => selectedIds.includes(String(s.id)));

  // Filter out any ineligible students
  const eligibleStudents = [];
  const ineligibleStudents = [];

  selectedStudents.forEach(s => {
    const isLeft = !isStudentActive(s);
    if (actionType === 'promote' || actionType === 'repeat') {
      if (isLeft) {
        ineligibleStudents.push({ student: s, reason: `Status is '${s.status}'` });
      } else if (s.session === nextSess) {
        ineligibleStudents.push({ student: s, reason: `Already enrolled in target session ${nextSess}` });
      } else {
        eligibleStudents.push(s);
      }
    } else if (actionType === 'left') {
      if (isLeft) {
        ineligibleStudents.push({ student: s, reason: 'Already marked as Left School' });
      } else {
        eligibleStudents.push(s);
      }
    }
  });

  if (!eligibleStudents.length) {
    toast('None of the selected students are eligible for this action.', 'error');
    return;
  }

  // Terminal class check for promotion
  if (actionType === 'promote') {
    const nextCls = getNextClass(fromCls);
    if (!nextCls) {
      toast('Class 12 is the final class. Students cannot be promoted beyond Class 12. Please use "Repeat Class" or "Mark School Left".', 'warning');
      return;
    }
  }

  // Setup confirmation modal
  curBulkPromotionAction = {
    actionType,
    fromCls,
    nextCls: actionType === 'promote' ? getNextClass(fromCls) : fromCls,
    sourceSess: activeSess,
    targetSess: nextSess,
    students: eligibleStudents
  };

  const titleEl = document.getElementById('prmConfirmTitle');
  const summaryEl = document.getElementById('prmConfirmSummary');
  const ineligibleEl = document.getElementById('prmConfirmIneligibleNotice');
  const listEl = document.getElementById('prmConfirmList');
  const btnEl = document.getElementById('prmConfirmBtn');

  if (actionType === 'promote') {
    if (titleEl) titleEl.textContent = '🎓 Confirm Bulk Student Promotion';
    if (summaryEl) {
      summaryEl.innerHTML = `You are about to promote <strong>${eligibleStudents.length} student(s)</strong> from <strong>${clL(fromCls)} (${activeSess})</strong> to <strong>${clL(getNextClass(fromCls))} (${nextSess})</strong>.<br><span style="font-size:12px;color:var(--txt2)">Permanent Admission Numbers and all historical fees and receipts will be safely preserved.</span>`;
    }
    if (btnEl) btnEl.textContent = `✓ Promote ${eligibleStudents.length} Student(s)`;
  } else if (actionType === 'repeat') {
    if (titleEl) titleEl.textContent = '🔁 Confirm Repeat Class';
    if (summaryEl) {
      summaryEl.innerHTML = `You are about to retain <strong>${eligibleStudents.length} student(s)</strong> in <strong>${clL(fromCls)}</strong> for the next session <strong>(${nextSess})</strong>.<br><span style="font-size:12px;color:var(--txt2)">Students will remain in ${clL(fromCls)} in the new session with their historical records preserved.</span>`;
    }
    if (btnEl) btnEl.textContent = `✓ Repeat ${eligibleStudents.length} Student(s)`;
  } else if (actionType === 'left') {
    if (titleEl) titleEl.textContent = '🚪 Confirm Mark School Left';
    if (summaryEl) {
      summaryEl.innerHTML = `You are about to mark <strong>${eligibleStudents.length} student(s)</strong> as <strong>Left School</strong>.<br><span style="font-size:12px;color:var(--red)">They will be excluded from future promotions and active lists. Their fee records, past dues, and receipts will remain intact.</span>`;
    }
    if (btnEl) btnEl.textContent = `✓ Mark ${eligibleStudents.length} as Left`;
  }

  if (ineligibleEl) {
    if (ineligibleStudents.length > 0) {
      ineligibleEl.innerHTML = `ℹ <strong>${ineligibleStudents.length} selected student(s) skipped</strong> as ineligible (${ineligibleStudents.map(i => `${i.student.name}: ${i.reason}`).join(', ')}).`;
      ineligibleEl.style.display = 'block';
    } else {
      ineligibleEl.style.display = 'none';
    }
  }

  if (listEl) {
    listEl.innerHTML = eligibleStudents.map(s => `
      <div style="padding:3px 0;display:flex;justify-content:space-between">
        <span><strong>${s.name}</strong> (Adm No: ${s.admno})</span>
        <span style="color:var(--txt2)">Current: ${clL(s.cls)} (${s.section || 'A'})</span>
      </div>
    `).join('');
  }

  openM('prmConfirmM');
}

function confirmBulkAction() {
  if (!curBulkPromotionAction) return;

  const { actionType, fromCls, nextCls, sourceSess, targetSess, students } = curBulkPromotionAction;
  if (isEl && window.electronAPI && typeof window.electronAPI.createAutomaticBackup === 'function') {
    window.electronAPI.createAutomaticBackup({ reason: `bulk_${actionType}` });
  }
  let count = 0;

  students.forEach(s => {
    getStudentEnrollments(s);

    const studentSourceSess = s.session || sourceSess;
    const studentFromCls = s.cls || fromCls;

    if (actionType === 'promote') {
      // 1. Update source session enrollment
      let srcEnr = s.enrollments.find(e => e.session === studentSourceSess);
      if (srcEnr) {
        srcEnr.status = 'Promoted';
        srcEnr.cls = studentFromCls;
      } else {
        s.enrollments.push({
          session: studentSourceSess,
          cls: studentFromCls,
          section: s.section || 'A',
          status: 'Promoted',
          enrolledAt: s.admissionDate || new Date().toISOString()
        });
      }

      // 2. Create or update target session enrollment
      let destEnr = s.enrollments.find(e => e.session === targetSess);
      if (destEnr) {
        destEnr.cls = nextCls;
        destEnr.section = s.section || 'A';
        destEnr.status = 'Active';
      } else {
        s.enrollments.push({
          session: targetSess,
          cls: nextCls,
          section: s.section || 'A',
          status: 'Active',
          enrolledAt: new Date().toISOString()
        });
      }

      // 3. Update top-level references
      s.session = targetSess;
      s.cls = nextCls;

      // 4. Update academicHistory for backwards compatibility (clean single entry per session)
      if (!s.academicHistory) s.academicHistory = [];
      s.academicHistory = s.academicHistory.filter(h => h.session !== studentSourceSess);
      s.academicHistory.push({
        session: studentSourceSess,
        cls: studentFromCls,
        section: s.section || 'A',
        promotedDate: new Date().toISOString()
      });
      count++;
    } else if (actionType === 'repeat') {
      let srcEnr = s.enrollments.find(e => e.session === studentSourceSess);
      if (srcEnr) {
        srcEnr.status = 'Repeated';
        srcEnr.cls = studentFromCls;
      }
      let destEnr = s.enrollments.find(e => e.session === targetSess);
      if (destEnr) {
        destEnr.cls = studentFromCls;
        destEnr.section = s.section || 'A';
        destEnr.status = 'Active';
      } else {
        s.enrollments.push({
          session: targetSess,
          cls: studentFromCls,
          section: s.section || 'A',
          status: 'Active',
          enrolledAt: new Date().toISOString()
        });
      }
      s.session = targetSess;
      s.cls = studentFromCls;
      if (!s.academicHistory) s.academicHistory = [];
      s.academicHistory = s.academicHistory.filter(h => h.session !== studentSourceSess);
      s.academicHistory.push({
        session: studentSourceSess,
        cls: studentFromCls,
        section: s.section || 'A',
        promotedDate: new Date().toISOString()
      });
      count++;
    } else if (actionType === 'left') {
      let curEnr = s.enrollments.find(e => e.session === (s.session || sourceSess));
      if (curEnr) curEnr.status = 'Left School';
      s.status = 'Left School';
      count++;
    }
  });

  saveDB(true);
  closeM('prmConfirmM');

  let logMsg = '';
  if (actionType === 'promote') {
    logMsg = `Bulk promoted ${count} students from ${clL(fromCls)} (${sourceSess}) to ${clL(nextCls)} (${targetSess})`;
  } else if (actionType === 'repeat') {
    logMsg = `Bulk retained ${count} students in ${clL(fromCls)} for session ${targetSess}`;
  } else if (actionType === 'left') {
    logMsg = `Marked ${count} students from ${clL(fromCls)} as Left School`;
  }

  logActivity('Student Promotion', logMsg);
  renderSessions();
  toast(`Success: ${logMsg}!`);
  curBulkPromotionAction = null;
}

// ============================================================
// 5. FEE STRUCTURE MANAGEMENT
// ============================================================
function renderFeeStructures() {
  const tb = document.getElementById('feeStructTb');
  if (!tb) return;
  const structures = DB.feeStructures || {};

  tb.innerHTML = CLASSES.map(c => {
    const s = structures[c] || { tuition: 400, transport: 300, admission: 500 };
    return `<tr>
      <td><strong>${clL(c)}</strong></td>
      <td><input type="number" id="fs_t_${c}" value="${s.tuition}" style="width:100px;border:1px solid var(--bdr);border-radius:4px;padding:4px 8px;font-size:12px"></td>
      <td><input type="number" id="fs_tr_${c}" value="${s.transport}" style="width:100px;border:1px solid var(--bdr);border-radius:4px;padding:4px 8px;font-size:12px"></td>
      <td><input type="number" id="fs_ad_${c}" value="${s.admission}" style="width:100px;border:1px solid var(--bdr);border-radius:4px;padding:4px 8px;font-size:12px"></td>
      <td><button class="btn bp bsm" onclick="saveFeeStructureRow('${c}')">💾 Update ${c}</button></td>
    </tr>`;
  }).join('');
}

function saveFeeStructureRow(c) {
  const t = parseFloat(document.getElementById('fs_t_' + c).value) || 0;
  const tr = parseFloat(document.getElementById('fs_tr_' + c).value) || 0;
  const ad = parseFloat(document.getElementById('fs_ad_' + c).value) || 0;

  if (!DB.feeStructures) DB.feeStructures = {};
  DB.feeStructures[c] = { tuition: t, transport: tr, admission: ad };

  saveDB(true);
  logActivity('Fee Structure Changed', `Updated fee structure for ${clL(c)}: School=${t}, Van=${tr}, Admission=${ad}`);
  toast(`Fee structure for ${clL(c)} updated!`);
}

// ============================================================
// 6. FEE COLLECTION & LEDGER
// ============================================================
function loadFeSt() {
  const clsEl = document.getElementById('fe_cl');
  const cls = clsEl ? clsEl.value : '';
  const sel = document.getElementById('fe_st');
  if (!sel) return;

  const prevVal = sel.value;
  let optionsHtml = '<option value="">-- Select Student --</option>';

  const eligibleStudents = (DB.students || []).filter(s => 
    s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni'
  );

  const filteredStudents = cls ? eligibleStudents.filter(s => s.cls === cls) : eligibleStudents;

  // Add "All Students" option
  const allLabel = cls ? `👥 All Students (${clL(cls)})` : '👥 All Students (All Classes)';
  optionsHtml += `<option value="all">${allLabel}</option>`;

  filteredStudents.forEach(s => {
    optionsHtml += `<option value="${s.id}">${s.name} (Adm: ${s.admno}${s.cls ? ' · Class ' + clL(s.cls) : ''}${s.session ? ' · ' + s.session : ''})</option>`;
  });

  // If a specific student was selected (e.g. from profile modal) but is filtered out, keep option available
  if (curFSid && curFSid !== 'all' && !filteredStudents.some(s => s.id === curFSid)) {
    const targetStudent = (DB.students || []).find(s => s.id === curFSid);
    if (targetStudent) {
      optionsHtml += `<option value="${targetStudent.id}">${targetStudent.name} (Adm: ${targetStudent.admno}${targetStudent.cls ? ' · Class ' + clL(targetStudent.cls) : ''}${targetStudent.status ? ' · [' + targetStudent.status + ']' : ''})</option>`;
    }
  }

  sel.innerHTML = optionsHtml;

  if (prevVal === 'all') {
    sel.value = 'all';
    curFSid = 'all';
  } else if (prevVal && filteredStudents.some(s => String(s.id) === String(prevVal))) {
    sel.value = prevVal;
    curFSid = parseInt(prevVal);
  } else if (curFSid && (curFSid === 'all' || (DB.students || []).some(s => s.id === curFSid))) {
    sel.value = String(curFSid);
  } else {
    sel.value = '';
    curFSid = null;
  }
}

function loadFeDt() {
  const sid = document.getElementById('fe_st')?.value;
  if (!sid) {
    curFSid = null;
    renderFeD();
    return;
  }
  if (sid === 'all') {
    curFSid = 'all';
    renderFeD();
    return;
  }
  curFSid = parseInt(sid);
  const s = (DB.students || []).find(x => x.id === curFSid);
  if (s && s.session) {
    const [stY] = parseSessionYears(s.session);
    const yrEl = document.getElementById('fe_yr');
    if (yrEl && stY) {
      const curY = parseInt(yrEl.value);
      if (curY !== stY && curY !== (stY + 1)) {
        yrEl.value = stY;
      }
    }
  }
  renderFeD();
}

function selectStudentForPayment(studentId) {
  const s = (DB.students || []).find(x => x.id === studentId);
  if (!s) return;
  const clEl = document.getElementById('fe_cl');
  if (clEl && clEl.value !== s.cls) {
    clEl.value = s.cls;
    loadFeSt();
  }
  const stEl = document.getElementById('fe_st');
  if (stEl) stEl.value = String(s.id);
  curFSid = s.id;
  if (s && s.session) {
    const [stY] = parseSessionYears(s.session);
    const yrEl = document.getElementById('fe_yr');
    if (yrEl && stY) {
      const curY = parseInt(yrEl.value);
      if (curY !== stY && curY !== (stY + 1)) {
        yrEl.value = stY;
      }
    }
  }
  renderFeD();
}

function feK() {
  const mo = document.getElementById('fe_mo')?.value || 'April';
  const yr = document.getElementById('fe_yr')?.value || '2026';
  return `${curFSid}_${mo}_${yr}`;
}

// Helper: Convert numbers to Indian Rupees in words
function numberToWordsINR(amount) {
  const num = Math.round(Number(amount) || 0);
  if (num === 0) return 'Zero Rupees Only';
  const a = ['','One ','Two ','Three ','Four ','Five ','Six ','Seven ','Eight ','Nine ','Ten ','Eleven ','Twelve ','Thirteen ','Fourteen ','Fifteen ','Sixteen ','Seventeen ','Eighteen ','Nineteen '];
  const b = ['', '', 'Twenty ','Thirty ','Forty ','Fifty ','Sixty ','Seventy ','Eighty ','Ninety '];
  function inWords(n) {
    if (n < 20) return a[n];
    if (n < 100) return b[Math.floor(n / 10)] + ((n % 10 !== 0) ? a[n % 10] : '');
    if (n < 1000) return a[Math.floor(n / 100)] + 'Hundred ' + ((n % 100 !== 0) ? inWords(n % 100) : '');
    if (n < 100000) return inWords(Math.floor(n / 1000)) + 'Thousand ' + ((n % 1000 !== 0) ? inWords(n % 1000) : '');
    if (n < 10000000) return inWords(Math.floor(n / 100000)) + 'Lakh ' + ((n % 100000 !== 0) ? inWords(n % 100000) : '');
    return inWords(Math.floor(n / 10000000)) + 'Crore ' + ((n % 10000000 !== 0) ? inWords(n % 10000000) : '');
  }
  return 'Rupees ' + inWords(num).replace(/\s+/g, ' ').trim() + ' Only';
}

// Student-wise Fee Configuration Helpers
function getStudentFeeConfig(sid) {
  if (!DB.feeConfig) DB.feeConfig = {};
  if (!DB.feeConfig[sid]) {
    DB.feeConfig[sid] = {
      customTuition: null,
      tuition: true,
      transportEnabled: true,
      customTransport: null,
      transport: true,
      examFee: 200,
      examEnabled: true,
      admission: true,
      customAdmission: null,
      previousArrears: 0,
      advanceBalance: 0
    };
  }
  const cfg = DB.feeConfig[sid];
  if (cfg.transportEnabled === undefined) cfg.transportEnabled = (cfg.transport !== false);
  if (cfg.transport === undefined) cfg.transport = cfg.transportEnabled;
  if (cfg.examFee === undefined) cfg.examFee = 200;
  if (cfg.examEnabled === undefined) cfg.examEnabled = true;
  if (cfg.advanceBalance === undefined) cfg.advanceBalance = 0;
  if (cfg.previousArrears === undefined) cfg.previousArrears = 0;
  return cfg;
}

function getStudentAdvanceBalance(sid) {
  const cfg = getStudentFeeConfig(sid);
  return Number(cfg.advanceBalance) || 0;
}

function setStudentAdvanceBalance(sid, amt) {
  const cfg = getStudentFeeConfig(sid);
  cfg.advanceBalance = Math.max(0, Math.round(Number(amt) || 0));
}

function getStudentPreviousArrears(sid) {
  const cfg = getStudentFeeConfig(sid);
  return Number(cfg.previousArrears) || 0;
}

function setStudentPreviousArrears(sid, amt) {
  const cfg = getStudentFeeConfig(sid);
  cfg.previousArrears = Math.max(0, Math.round(Number(amt) || 0));
}

function getStudentPreviousArrearsBreakdown(s, curSess = null) {
  if (!s) return [];
  const sess = curSess || s?.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const cKey = `${s.id}_${sess}`;
  if (_idxStudentArrearsBreakdown.has(cKey)) {
    return _idxStudentArrearsBreakdown.get(cKey);
  }
  const [curStartY] = parseSessionYears(sess);
  const items = [];

  // Determine student's admission session start year
  const admStartY = getStudentAdmissionSessionYears(s);
  const enrollments = getStudentEnrollments(s);
  const studentPastSessions = (s.academicHistory || []).map(h => h.session).filter(Boolean);
  enrollments.forEach(e => { if (e.session) studentPastSessions.push(e.session); });
  let feeRecordSum = 0;

  // 1. Group previous session fee records by category using O(1) indexed fees
  const pastRecordsByCategory = {};
  ensurePerformanceIndices();
  const stFees = _idxFeesByStudent.get(s.id) || _idxFeesByStudent.get(parseInt(s.id)) || [];

  stFees.forEach(({ key: k, arr }) => {
    const parts = k.split('_');
    const mo = parts[1], yr = parseInt(parts[2]);
    const mIdx = MONTHS_LIST.indexOf(mo);
    const feeStartY = (mIdx < 9) ? yr : yr - 1;

    // Must be strictly prior to current session
    if (feeStartY < curStartY) {
      const sessLabel = `${feeStartY}–${String(feeStartY + 1).slice(-2)}`;
      const sessLabelAlt = `${feeStartY}-${String(feeStartY + 1).slice(-2)}`;

      arr.forEach(f => {
        if (f.enabled !== false && !f.paid) {
          const amt = Number(f.amount) || 0;
          const partialPaid = Number(f.partialPaid) || 0;
          const rem = f.partialRemaining !== undefined ? Number(f.partialRemaining) : (amt - partialPaid);
          if (rem > 0) {
            feeRecordSum += rem;
            const normCat = (f.type === 'Tuition Fee') ? 'School Fee' : (f.type === 'Van Fee' ? 'Transport Fee' : f.type);
            const groupKey = `${sessLabel}__${normCat}`;
            if (!pastRecordsByCategory[groupKey]) pastRecordsByCategory[groupKey] = [];
            pastRecordsByCategory[groupKey].push({
              session: sessLabel,
              mo,
              yr,
              feeStartY,
              category: normCat,
              rawType: f.type,
              amount: rem,
              originalAmount: amt,
              paidAmount: partialPaid,
              name: f.name || f.label || ''
            });
          }
        }
      });
    }
  });

  // Group consecutive months for each category within each previous session
  Object.keys(pastRecordsByCategory).forEach(groupKey => {
    const list = pastRecordsByCategory[groupKey];
    list.sort((a, b) => {
      const yA = parseInt(a.yr) || 0, yB = parseInt(b.yr) || 0;
      if (yA !== yB) return yA - yB;
      return MONTHS_LIST.indexOf(a.mo) - MONTHS_LIST.indexOf(b.mo);
    });

    let curGroup = null;
    list.forEach(rec => {
      if (!curGroup) {
        curGroup = {
          session: rec.session,
          category: rec.category,
          rawType: rec.rawType,
          startMo: rec.mo,
          startYr: rec.yr,
          endMo: rec.mo,
          endYr: rec.yr,
          originalAmount: rec.originalAmount,
          paidAmount: rec.paidAmount,
          remainingAmount: rec.amount,
          name: rec.name || ''
        };
      } else if ((rec.category === 'School Fee' || rec.category === 'Transport Fee') && areMonthsConsecutive(curGroup.endMo, curGroup.endYr, rec.mo, rec.yr)) {
        curGroup.endMo = rec.mo;
        curGroup.endYr = rec.yr;
        curGroup.originalAmount += rec.originalAmount;
        curGroup.paidAmount += rec.paidAmount;
        curGroup.remainingAmount += rec.amount;
      } else {
        let periodText = '';
        if (curGroup.category === 'Admission Fee') {
          periodText = `Session ${curGroup.session}`;
        } else {
          periodText = formatFullPeriodRange(curGroup.startMo, curGroup.startYr, curGroup.endMo, curGroup.endYr);
        }
        items.push({
          session: curGroup.session,
          period: periodText,
          category: curGroup.category,
          rawType: curGroup.rawType || curGroup.category,
          startMo: curGroup.startMo,
          startYr: curGroup.startYr,
          endMo: curGroup.endMo,
          endYr: curGroup.endYr,
          originalAmount: curGroup.originalAmount,
          paidAmount: curGroup.paidAmount,
          remainingAmount: curGroup.remainingAmount,
          source: 'fee_record'
        });
        curGroup = {
          session: rec.session,
          category: rec.category,
          rawType: rec.rawType,
          startMo: rec.mo,
          startYr: rec.yr,
          endMo: rec.mo,
          endYr: rec.yr,
          originalAmount: rec.originalAmount,
          paidAmount: rec.paidAmount,
          remainingAmount: rec.amount,
          name: rec.name || ''
        };
      }
    });
    if (curGroup) {
      let periodText = '';
      if (curGroup.category === 'Admission Fee') {
        periodText = `Session ${curGroup.session}`;
      } else {
        periodText = formatFullPeriodRange(curGroup.startMo, curGroup.startYr, curGroup.endMo, curGroup.endYr);
      }
      items.push({
        session: curGroup.session,
        period: periodText,
        category: curGroup.category,
        rawType: curGroup.rawType || curGroup.category,
        startMo: curGroup.startMo,
        startYr: curGroup.startYr,
        endMo: curGroup.endMo,
        endYr: curGroup.endYr,
        originalAmount: curGroup.originalAmount,
        paidAmount: curGroup.paidAmount,
        remainingAmount: curGroup.remainingAmount,
        source: 'fee_record'
      });
    }
  });

  // 2. Manually configured previous session arrears from student fee config (opening balance carried forward)
  // Reconcile with fee records to ensure zero double counting
  const manualArrears = getStudentPreviousArrears(s.id);
  if (manualArrears > 0) {
    const unrepresentedManual = Math.max(0, manualArrears - feeRecordSum);
    if (unrepresentedManual > 0) {
      const prevStart = curStartY - 1;
      const prevEnd = String(curStartY).slice(-2);
      const prevSess = `${prevStart}–${prevEnd}`;
      items.push({
        session: prevSess,
        period: 'Historical period unavailable',
        category: 'Unallocated Previous Session Arrears',
        rawType: 'Previous Session Arrears',
        originalAmount: unrepresentedManual,
        paidAmount: 0,
        remainingAmount: unrepresentedManual,
        source: 'config',
        isUnallocated: true
      });
    }
  }

  _idxStudentArrearsBreakdown.set(cKey, items);
  return items;
}

function showArrearsDetailModal() {
  if (!curFSid) {
    toast('Please select a student from the dropdown first', 'warning');
    return;
  }
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;

  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const breakdown = getStudentPreviousArrearsBreakdown(s, curSess);
  const totalArrears = breakdown.reduce((sum, it) => sum + it.remainingAmount, 0);

  // Group by academic session
  const sessionMap = {};
  breakdown.forEach(item => {
    if (!sessionMap[item.session]) sessionMap[item.session] = [];
    sessionMap[item.session].push(item);
  });

  const bEl = document.getElementById('arrearsDetailBody');
  if (bEl) {
    if (breakdown.length === 0) {
      bEl.innerHTML = `
        <div style="background:var(--gl);padding:14px;border-radius:8px;text-align:center;border:1px solid #a9dfbf">
          <div style="font-size:24px;margin-bottom:4px">✓</div>
          <div style="font-weight:700;color:var(--grn);font-size:14px">No Previous Academic Session Arrears</div>
          <div style="font-size:12px;color:var(--txt2);margin-top:4px">${s.name} (Adm: ${s.admno}) has zero carried forward arrears from previous sessions.</div>
        </div>`;
    } else {
      let sessionsHtml = '';
      Object.entries(sessionMap).forEach(([sess, arr]) => {
        const sessTotal = arr.reduce((sum, it) => sum + it.remainingAmount, 0);
        sessionsHtml += `
          <div style="margin-bottom:14px;border:1px solid #fed7aa;border-radius:8px;overflow:hidden;background:#fff">
            <div style="background:#fff7ed;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #fed7aa">
              <span style="font-weight:700;font-size:12.5px;color:#c2410c">Academic Session ${sess}</span>
              <span style="font-size:11.5px;color:#c2410c;font-weight:700">Subtotal: ₹${sessTotal.toLocaleString('en-IN')} (${arr.length} obligation${arr.length > 1 ? 's' : ''})</span>
            </div>
            <table style="width:100%;font-size:12px">
              <thead style="background:#fefce8;font-size:11px;color:var(--txt2)">
                <tr>
                  <th style="padding:6px 10px;text-align:left">Period</th>
                  <th style="padding:6px 10px;text-align:left">Fee Category</th>
                  <th style="padding:6px 10px;text-align:right">Original Fee</th>
                  <th style="padding:6px 10px;text-align:right">Paid</th>
                  <th style="padding:6px 10px;text-align:right">Remaining Due</th>
                </tr>
              </thead>
              <tbody>
                ${arr.map(it => {
                  const isUnallocated = (it.source === 'config' || it.isUnallocated || (it.category && it.category.includes('Unallocated')));
                  const pText = isUnallocated ? '<span style="color:var(--txt2);font-style:italic">Historical period unavailable</span>' : escapeHtml(it.period);
                  const cText = isUnallocated ? '<span style="color:#c2410c;font-weight:600">Unallocated Previous Session Arrears</span>' : `<strong>${escapeHtml(it.category)}</strong>`;
                  return `
                  <tr style="border-top:1px solid #f0f0f0">
                    <td style="padding:6px 10px">${pText}</td>
                    <td style="padding:6px 10px">${cText}</td>
                    <td style="padding:6px 10px;text-align:right">₹${Number(it.originalAmount).toLocaleString('en-IN')}</td>
                    <td style="padding:6px 10px;text-align:right;color:var(--grn)">₹${Number(it.paidAmount).toLocaleString('en-IN')}</td>
                    <td style="padding:6px 10px;text-align:right;font-weight:700;color:var(--red)">₹${Number(it.remainingAmount).toLocaleString('en-IN')}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`;
      });

      bEl.innerHTML = `
        <div style="background:var(--bg);border-radius:8px;padding:10px 14px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center">
          <div>
            <div style="font-weight:700;font-size:14px">${s.name} (Adm: ${s.admno})</div>
            <div style="font-size:11.5px;color:var(--txt2)">Class ${clL(s.cls)} (${s.section || 'A'}) | Current Active Session: ${curSess}</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:11px;color:var(--txt2)">Total Arrears Carried Forward</div>
            <div style="font-size:16px;font-weight:700;color:var(--red)">₹${totalArrears.toLocaleString('en-IN')}</div>
          </div>
        </div>

        <div style="font-size:11px;color:var(--txt2);margin-bottom:8px">Itemized breakdown of all unpaid obligations preserved from prior sessions:</div>
        <div style="max-height:280px;overflow-y:auto">
          ${sessionsHtml}
        </div>

        <div style="background:#fee2e2;border:1px solid #fca5a5;border-radius:6px;padding:10px 14px;margin-top:10px;display:flex;justify-content:space-between;align-items:center;font-size:12.5px;font-weight:700">
          <span style="color:var(--red)">Total Cumulative Previous Session Arrears:</span>
          <span style="color:var(--red);font-size:16px">₹${totalArrears.toLocaleString('en-IN')}</span>
        </div>`;
    }
  }

  openM('arrearsDetailM');
}

function calcStudentPreviousArrears(s, curSess = null) {
  if (!s) return 0;
  const sess = curSess || s?.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const cKey = `${s.id}_${sess}`;
  if (_idxStudentPreviousArrears.has(cKey)) {
    return _idxStudentPreviousArrears.get(cKey);
  }
  const breakdown = getStudentPreviousArrearsBreakdown(s, sess);
  const total = breakdown.reduce((sum, it) => sum + it.remainingAmount, 0);
  _idxStudentPreviousArrears.set(cKey, total);
  return total;
}

function calcStudentCurrentSessionDue(s, curSess = null) {
  if (!s) return 0;
  const sess = curSess || s.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const cKey = `${s.id}_${sess}`;
  if (_idxStudentCurrentSessionDue.has(cKey)) {
    return _idxStudentCurrentSessionDue.get(cKey);
  }

  const [startY, endY] = parseSessionYears(sess);
  let total = 0;
  ensurePerformanceIndices();
  const stPayments = _idxPaymentsByStudent.get(s.id) || [];

  MONTHS_LIST.forEach((mo, idx) => {
    const yr = (idx < 9) ? startY : endY;
    if (isFeeRecordCurrentlyDue(mo, yr, sess) && isPeriodValidForStudent(s, mo, yr)) {
      const key = `${s.id}_${mo}_${yr}`;
      if (DB.fees && Array.isArray(DB.fees[key]) && DB.fees[key].length > 0) {
        const existingTypes = new Set();
        DB.fees[key].forEach(f => {
          if (f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee') {
            existingTypes.add(f.type);
            if (!f.paid) {
              const amt = Number(f.amount) || 0;
              const disc = Number(f.discount) || 0;
              const partialPaid = Number(f.partialPaid) || 0;
              const rem = (f.partialRemaining !== undefined && f.partialRemaining !== null)
                ? Number(f.partialRemaining)
                : Math.max(0, amt - disc - partialPaid);
              total += Math.max(0, rem);
            }
          }
        });
        // Check for any applicable category in getEffectiveFeesForStudent not yet registered in DB.fees
        const eff = getEffectiveFeesForStudent(s, mo, yr);
        eff.forEach(effItem => {
          if (effItem.enabled !== false && !existingTypes.has(effItem.type) && effItem.type !== 'Van Fee' && effItem.type !== 'Transport Fee') {
            let isCovered = false;
            if (stPayments.length > 0) {
              isCovered = stPayments.some(p => {
                if (p.reversed) return false;
                if (Array.isArray(p.items)) {
                  return p.items.some(it => it.month === mo && Number(it.year) === Number(yr) && it.type === effItem.type);
                }
                return p.category === effItem.type && p.period && p.period.includes(mo);
              });
            }
            if (!isCovered) {
              total += (Number(effItem.amount) || 0);
            }
          }
        });
      } else {
        // Not initialized in DB.fees yet, calculate effective configured dues
        const eff = getEffectiveFeesForStudent(s, mo, yr);
        eff.forEach(f => {
          if (f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee') {
            let paidAmt = 0;
            if (stPayments.length > 0) {
              stPayments.forEach(p => {
                if (!p.reversed) {
                  if (Array.isArray(p.items)) {
                    p.items.forEach(it => {
                      if (it.month === mo && Number(it.year) === Number(yr) && it.type === f.type) {
                        paidAmt += (Number(it.paidAmount || it.baseAmount || it.amount) || 0);
                      }
                    });
                  } else if (p.category === f.type && p.period && p.period.includes(mo)) {
                    paidAmt += (Number(p.amount) || 0);
                  }
                }
              });
            }
            const rem = Math.max(0, (Number(f.amount) || 0) - paidAmt);
            total += rem;
          }
        });
      }
    }
  });

  _idxStudentCurrentSessionDue.set(cKey, total);
  return total;
}

function calcStudentSessionPaid(s, curSess = null) {
  if (!s) return 0;
  const sess = curSess || s?.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  let total = 0;
  ensurePerformanceIndices();
  const stFees = _idxFeesByStudent.get(s.id) || [];
  stFees.forEach(({ key: k, arr }) => {
    if (!Array.isArray(arr)) return;
    const parts = k.split('_');
    const mo = parts[1], yr = parseInt(parts[2]);
    if (isFeeInAcademicSession(mo, yr, sess)) {
      arr.forEach(f => {
        if (f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee') {
          const actualPaid = (f.partialPaid !== undefined && f.partialPaid !== null)
            ? Number(f.partialPaid)
            : (f.paid ? Math.max(0, (Number(f.amount) || 0) - (Number(f.discount) || 0)) : 0);
          total += actualPaid;
        }
      });
    }
  });
  return total;
}

function getEffectiveFeesForStudent(s, targetMonth = null, targetYear = null) {
  if (!s) return [];
  const mo = targetMonth || document.getElementById('fe_mo')?.value || 'April';
  const yr = targetYear || document.getElementById('fe_yr')?.value || '2026';

  // Check student period validity (respect admission date and session boundary)
  if (!isPeriodValidForStudent(s, mo, yr)) {
    return [];
  }

  const mIdx = MONTHS_LIST.indexOf(mo);
  const feeStartY = (mIdx < 9) ? parseInt(yr) : parseInt(yr) - 1;
  const feeSess = `${feeStartY}–${String(feeStartY + 1).slice(-2)}`;
  const feeSessAlt = `${feeStartY}-${String(feeStartY + 1).slice(-2)}`;

  const enrollments = getStudentEnrollments(s);
  const enr = enrollments.find(e => e.session === feeSess || e.session === feeSessAlt);
  const effectiveClass = enr ? enr.cls : s.cls;
  const struct = (DB.feeStructures && DB.feeStructures[effectiveClass]) ? DB.feeStructures[effectiveClass] : { tuition: 400, transport: 300, admission: 500, examFee: 200 };
  const cfg = getStudentFeeConfig(s.id);
  const curSess = enr ? enr.session : (s.session || (DB.settings && DB.settings.currentSession) || '2026–27');

  // 1. School Fee
  const schoolAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
    ? Number(cfg.customTuition)
    : struct.tuition;
  const schoolEnabled = cfg.tuition !== false;

  // 2. Exam Fee (Charged in September, December, March)
  const isExamMonth = ['September', 'December', 'March'].includes(mo);
  const examAmt = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
    ? Number(cfg.examFee)
    : (struct.examFee || 200);
  const examAlreadyPaid = isExamFeeAlreadyPaid(s.id, mo, yr);
  const examEnabled = isExamMonth && !examAlreadyPaid && (cfg.examEnabled !== false);

  // 3. Admission Fee (One-time per active academic session)
  const admAlreadyPaid = isAdmissionFeeAlreadyPaid(s.id, curSess);
  const admAmt = (cfg.customAdmission !== null && cfg.customAdmission !== undefined && cfg.customAdmission !== '' && !isNaN(Number(cfg.customAdmission)))
    ? Number(cfg.customAdmission)
    : (struct.admission || 500);

  // Admission Fee is one-time per academic session, scheduled in April
  const isFirstMonth = (mo === 'April');
  const admEnabled = isFirstMonth && !admAlreadyPaid && (cfg.admission !== false);

  const list = [
    { type: 'School Fee', amount: schoolAmt, enabled: schoolEnabled }
  ];
  if (examEnabled) {
    list.push({ type: 'Exam Fee', amount: examAmt, enabled: true });
  }
  if (admEnabled) {
    list.push({ type: 'Admission Fee', amount: admAmt, enabled: true });
  }
  return list;
}

function initFeeLedger(s, targetMonth = null, targetYear = null) {
  if (!s) return [];
  const mo = targetMonth || document.getElementById('fe_mo')?.value || 'April';
  const yr = targetYear || document.getElementById('fe_yr')?.value || '2026';
  const key = `${s.id}_${mo}_${yr}`;

  const curSess = s.session || (DB.settings && DB.settings.currentSession) || '2026–27';

  // If period is not valid for student:
  if (!isPeriodValidForStudent(s, mo, yr)) {
    if (DB.fees && Array.isArray(DB.fees[key]) && DB.fees[key].length > 0) {
      return DB.fees[key].filter(f => f.type !== 'Van Fee' && f.type !== 'Transport Fee');
    }
    return [];
  }

  const mIdx = MONTHS_LIST.indexOf(mo);
  const feeStartY = (mIdx >= 0 && mIdx < 9) ? parseInt(yr, 10) : (parseInt(yr, 10) - 1);
  const feeSess = !isNaN(feeStartY) ? `${feeStartY}–${String(feeStartY + 1).slice(-2)}` : curSess;

  // Historical session protection: never mutate or auto-generate records for past completed sessions
  if (typeof isHistoricalSession === 'function' && isHistoricalSession(feeSess)) {
    return (DB.fees && Array.isArray(DB.fees[key]))
      ? DB.fees[key].filter(f => f.type !== 'Van Fee' && f.type !== 'Transport Fee')
      : [];
  }

  const isValidSession = isFeeInAcademicSession(mo, yr, curSess);

  if (!DB.fees[key]) {
    const effective = getEffectiveFeesForStudent(s, mo, yr)
      .filter(f => f.enabled)
      .map(f => ({ type: f.type, amount: f.amount, paid: false, date: '', receiptNo: '', enabled: true }));

    // Only persist auto-generated empty fee records if they belong to valid active session
    if (isValidSession) {
      DB.fees[key] = effective;
      // Passive ledger initialization - do not trigger synchronous auto-save
    }
    return effective;
  } else {
    // Synchronize while strictly preserving all existing, paid, and custom items
    DB.fees[key] = DB.fees[key].filter(f => !(!f.paid && (f.type === 'Van Fee' || f.type === 'Transport Fee')));
    const existing = DB.fees[key];
    const effective = getEffectiveFeesForStudent(s, mo, yr);
    effective.forEach(eff => {
      const found = existing.find(x => x.type === eff.type);
      if (!found && eff.enabled) {
        existing.push({ type: eff.type, amount: eff.amount, paid: false, date: '', receiptNo: '', enabled: true });
      } else if (found && !found.paid) {
        found.enabled = eff.enabled;
        // Do not overwrite amount if fee is partially paid or has active partial progress
        if (eff.enabled && !(found.partialPaid > 0) && !(found.discount > 0)) {
          found.amount = eff.amount;
        }
      }
    });
    return DB.fees[key];
  }
}

// Student Quick Search & 12-Month Session Overview
function onFeeStudentSearch(query) {
  const resEl = document.getElementById('feSearchResults');
  if (!resEl) return;
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    resEl.style.display = 'none';
    resEl.innerHTML = '';
    return;
  }

  const matches = (DB.students || []).filter(s => {
    if (s.status === 'Inactive' || s.status === 'Left School' || s.status === 'Alumni') return false;
    return (s.name && s.name.toLowerCase().includes(q)) ||
      String(s.admno).toLowerCase().includes(q) ||
      (s.cls && s.cls.toLowerCase().includes(q)) ||
      (s.phone && s.phone.includes(q)) ||
      (s.father && s.father.toLowerCase().includes(q));
  }).slice(0, 8);

  if (!matches.length) {
    resEl.innerHTML = '<div style="padding:10px 12px;font-size:12px;color:var(--txt2);text-align:center">No matching students found</div>';
    resEl.style.display = 'block';
    return;
  }

  resEl.innerHTML = matches.map(s => `
    <div class="fe-sr-item" onclick="selectStudentFromSearch(${s.id})">
      <div>
        <strong>${s.name}</strong>
        <span style="font-size:11px;color:var(--txt2);margin-left:6px">${clL(s.cls)} (Sec ${s.section || 'A'}) | Father: ${s.father}</span>
      </div>
      <div><span class="chip cb2" style="font-size:10.5px">Adm: ${s.admno}</span></div>
    </div>`).join('');
  resEl.style.display = 'block';
}

function clearFeeSearch() {
  const inp = document.getElementById('fe_search');
  if (inp) inp.value = '';
  const resEl = document.getElementById('feSearchResults');
  if (resEl) {
    resEl.innerHTML = '';
    resEl.style.display = 'none';
  }
}

function selectStudentFromSearch(sid) {
  const s = DB.students.find(x => x.id === sid);
  if (!s) return;
  clearFeeSearch();
  const clEl = document.getElementById('fe_cl');
  if (clEl) clEl.value = s.cls;
  loadFeSt();
  const stEl = document.getElementById('fe_st');
  if (stEl) stEl.value = String(s.id);
  curFSid = s.id;
  renderFeD();
}

function render12MonthSessionOverview(s) {
  const ovCard = document.getElementById('feStudentOverviewCard');
  if (!ovCard) return;

  if (!s) {
    ovCard.style.display = 'none';
    return;
  }

  ovCard.style.display = 'block';
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(curSess);

  // Student Meta
  const nameEl = document.getElementById('feOvStudentName');
  const metaEl = document.getElementById('feOvStudentMeta');
  if (nameEl) nameEl.textContent = `${s.name} (Adm: ${s.admno})`;
  if (metaEl) metaEl.textContent = `${clL(s.cls)} (Sec ${s.section || 'A'}) | Father: ${s.father} | Phone: ${s.phone || '–'} | Session: ${curSess}`;

  // 4 Financial Summary Badges
  const curDue = calcStudentCurrentSessionDue(s, curSess);
  const arrears = calcStudentPreviousArrears(s, curSess);
  const advBal = getStudentAdvanceBalance(s.id);
  const paidTot = calcStudentSessionPaid(s, curSess);

  const cdEl = document.getElementById('feOvCurDue');
  const arEl = document.getElementById('feOvArrears');
  const adEl = document.getElementById('feOvAdvance');
  const pdEl = document.getElementById('feOvPaid');

  if (cdEl) cdEl.textContent = '₹' + curDue.toLocaleString('en-IN');
  if (arEl) arEl.textContent = '₹' + arrears.toLocaleString('en-IN');
  if (adEl) adEl.textContent = '₹' + advBal.toLocaleString('en-IN');
  if (pdEl) pdEl.textContent = '₹' + paidTot.toLocaleString('en-IN');

  // 12-Month Grid
  const gridEl = document.getElementById('fe12MonthGrid');
  if (!gridEl) return;

  const curMo = document.getElementById('fe_mo')?.value || 'April';
  const curYr = parseInt(document.getElementById('fe_yr')?.value) || 2026;

  gridEl.innerHTML = MONTHS_LIST.map((mo, idx) => {
    const yr = (idx < 9) ? startY : endY;
    const isSelected = (mo === curMo && yr === curYr);
    const key = `${s.id}_${mo}_${yr}`;
    const fees = DB.fees[key] || [];

    const isDue = isFeeRecordCurrentlyDue(mo, yr, curSess);
    const enabledFees = fees.filter(f => f.enabled !== false);
    const hasFees = enabledFees.length > 0;
    const allPaid = hasFees && enabledFees.every(f => f.paid);
    const anyPaid = enabledFees.some(f => f.paid);

    let statusChip = '';
    let cardBg = '#fff';
    let amtLabel = '';

    if (allPaid) {
      statusChip = '<span class="chip cg" style="font-size:10px">Paid ✓</span>';
      cardBg = '#eafaf1';
      const totPaid = enabledFees.reduce((a, f) => a + (Number(f.amount) || 0), 0);
      amtLabel = `<span style="color:var(--grn);font-size:11px;font-weight:600">₹${totPaid.toLocaleString('en-IN')}</span>`;
    } else if (anyPaid) {
      statusChip = '<span class="chip cy" style="font-size:10px">Partial</span>';
      cardBg = '#fefde8';
      const rem = enabledFees.filter(f => !f.paid).reduce((a, f) => a + (Number(f.amount) || 0), 0);
      amtLabel = `<span style="color:var(--ylw);font-size:11px;font-weight:600">Due: ₹${rem.toLocaleString('en-IN')}</span>`;
    } else if (isDue) {
      statusChip = '<span class="chip cr" style="font-size:10px">Due</span>';
      cardBg = '#fdf2f2';
      const eff = getEffectiveFeesForStudent(s, mo, yr).filter(f => f.enabled);
      const effTot = eff.reduce((a, f) => a + (Number(f.amount) || 0), 0);
      amtLabel = `<span style="color:var(--red);font-size:11px;font-weight:600">₹${effTot.toLocaleString('en-IN')}</span>`;
    } else {
      statusChip = '<span class="chip cgr" style="font-size:10px">Upcoming</span>';
      cardBg = '#fbfcfc';
      amtLabel = '<span style="color:var(--txt2);font-size:11px">Future</span>';
    }

    return `
      <div class="mc-card ${isSelected ? 'active' : ''}" style="background:${isSelected ? '#fff' : cardBg}" onclick="selectFeeMonth('${mo}', ${yr})">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span class="mo-name">${mo.substring(0, 3)} ${yr}</span>
          ${statusChip}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px">
          ${amtLabel}
          ${isSelected ? '<span style="font-size:9.5px;color:var(--red);font-weight:700">ACTIVE</span>' : ''}
        </div>
      </div>`;
  }).join('');
}

function selectFeeMonth(mo, yr) {
  const mEl = document.getElementById('fe_mo');
  const yEl = document.getElementById('fe_yr');
  if (mEl) mEl.value = mo;
  if (yEl) yEl.value = yr;
  renderFeD();
}

function getGroupedOverdueFees(s, curSess, selIdx) {
  const [startY, endY] = parseSessionYears(curSess);
  const schoolFeeGroups = [];
  const specialItems = [];
  let currentSchoolRun = null;

  for (let pi = 0; pi < selIdx; pi++) {
    const pMo = MONTHS_LIST[pi];
    const pYr = (pi < 9) ? startY : endY;
    const pFees = initFeeLedger(s, pMo, pYr).filter(f => f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee');

    // 1. Monthly School Fee
    const schoolFee = pFees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee'));
    if (schoolFee && !schoolFee.paid) {
      const amt = Number(schoolFee.amount) || 0;
      const partialPaid = Number(schoolFee.partialPaid) || 0;
      const rem = schoolFee.partialRemaining !== undefined ? Number(schoolFee.partialRemaining) : (amt - partialPaid);
      const isPartial = partialPaid > 0;
      const monthItem = {
        mo: pMo,
        yr: pYr,
        mIdx: pi,
        amount: amt,
        paid: partialPaid,
        remaining: rem,
        isPartial,
        monthKey: `${pMo}_${pYr}`
      };

      if (currentSchoolRun && pi === currentSchoolRun.lastIndex + 1) {
        currentSchoolRun.items.push(monthItem);
        currentSchoolRun.totalRemaining += rem;
        currentSchoolRun.lastIndex = pi;
        currentSchoolRun.endMo = pMo;
        currentSchoolRun.endYr = pYr;
        currentSchoolRun.count++;
        currentSchoolRun.monthKeys.push(`${pMo}_${pYr}`);
        if (isPartial) currentSchoolRun.hasPartial = true;
      } else {
        if (currentSchoolRun) schoolFeeGroups.push(currentSchoolRun);
        currentSchoolRun = {
          type: 'School Fee',
          startMo: pMo,
          startYr: pYr,
          endMo: pMo,
          endYr: pYr,
          count: 1,
          totalRemaining: rem,
          hasPartial: isPartial,
          startIndex: pi,
          lastIndex: pi,
          items: [monthItem],
          monthKeys: [`${pMo}_${pYr}`]
        };
      }
    } else {
      if (currentSchoolRun) {
        schoolFeeGroups.push(currentSchoolRun);
        currentSchoolRun = null;
      }
    }

    // 2. Special / Non-Monthly Fees (Exam Fee, Admission Fee, Custom charges)
    pFees.forEach(f => {
      if (f.type !== 'School Fee' && f.type !== 'Tuition Fee' && !f.paid) {
        const amt = Number(f.amount) || 0;
        const partialPaid = Number(f.partialPaid) || 0;
        const rem = f.partialRemaining !== undefined ? Number(f.partialRemaining) : (amt - partialPaid);
        specialItems.push({
          type: f.type,
          mo: pMo,
          yr: pYr,
          mIdx: pi,
          amount: amt,
          paid: partialPaid,
          remaining: rem,
          isPartial: partialPaid > 0,
          monthKey: `${pMo}_${pYr}`
        });
      }
    });
  }

  if (currentSchoolRun) {
    schoolFeeGroups.push(currentSchoolRun);
  }

  return { schoolFeeGroups, specialItems };
}

function openCombinedPayWithSelection(targetMonths, targetCategory) {
  openCombinedPay(targetMonths, targetCategory);
}

// Helper: Group consecutive School Fee months into a single line item with accumulated totals
function groupReceiptItems(items) {
  if (!Array.isArray(items) || items.length === 0) return [];

  const schoolItems = [];
  const otherItems = [];

  items.forEach(it => {
    const itType = it.type || '';
    const baseAmt = Number(it.baseAmount !== undefined ? it.baseAmount : it.amount) || 0;
    const paidAmt = Number(it.paidAmount !== undefined ? it.paidAmount : it.amount) || 0;
    const discAmt = Number(it.discount) || 0;
    const remDue = Number(it.remainingDue !== undefined ? it.remainingDue : (it.partialRemaining !== undefined ? it.partialRemaining : 0)) || 0;

    if (itType === 'School Fee' || itType === 'Tuition Fee') {
      const mIdx = MONTHS_LIST.indexOf(it.month);
      schoolItems.push({
        ...it,
        type: 'School Fee',
        baseAmount: baseAmt,
        paidAmount: paidAmt,
        amount: paidAmt,
        discount: discAmt,
        remainingDue: remDue,
        discountReason: it.discountReason || '',
        mIdx: mIdx >= 0 ? mIdx : 99,
        year: parseInt(it.year) || 0
      });
    } else {
      otherItems.push({
        ...it,
        type: itType,
        baseAmount: baseAmt,
        paidAmount: paidAmt,
        amount: paidAmt,
        discount: discAmt,
        remainingDue: remDue,
        discountReason: it.discountReason || ''
      });
    }
  });

  // Sort schoolItems chronologically by year then session month index
  schoolItems.sort((a, b) => {
    if (a.year !== b.year) return a.year - b.year;
    return a.mIdx - b.mIdx;
  });

  const grouped = [];
  let curRun = null;

  function formatSchoolRun(run) {
    const period = run.count === 1
      ? `${run.startMo} ${run.startYr}`
      : `${run.startMo} ${run.startYr} – ${run.endMo} ${run.endYr}`;
    return {
      type: 'School Fee',
      period: period,
      count: run.count,
      baseAmount: run.baseAmount,
      discount: run.discount,
      paidAmount: run.paidAmount,
      amount: run.paidAmount,
      remainingDue: run.remainingDue,
      discountReason: run.discountReasons.filter(Boolean).join(', ') || '',
      label: `School Fee (${period})`
    };
  }

  schoolItems.forEach(it => {
    // Check if consecutive month in same sequence and session
    const sameSession = !it.session || !curRun?.session || it.session === curRun.session;
    const isConsecutive = curRun && sameSession && (
      (it.year === curRun.lastYr && it.mIdx === curRun.lastMIdx + 1) ||
      (it.year === curRun.lastYr + 1 && curRun.lastMIdx === 8 && it.mIdx === 9) // December -> January session rollover
    );

    if (isConsecutive) {
      curRun.endMo = it.month;
      curRun.endYr = it.year;
      curRun.lastMIdx = it.mIdx;
      curRun.lastYr = it.year;
      curRun.count++;
      curRun.baseAmount += it.baseAmount;
      curRun.discount += it.discount;
      curRun.paidAmount += it.paidAmount;
      curRun.remainingDue += it.remainingDue;
      if (it.discountReason && !curRun.discountReasons.includes(it.discountReason)) {
        curRun.discountReasons.push(it.discountReason);
      }
    } else {
      if (curRun) {
        grouped.push(formatSchoolRun(curRun));
      }
      curRun = {
        type: 'School Fee',
        session: it.session || '',
        startMo: it.month,
        startYr: it.year,
        endMo: it.month,
        endYr: it.year,
        firstMIdx: it.mIdx,
        lastMIdx: it.mIdx,
        firstYr: it.year,
        lastYr: it.year,
        count: 1,
        baseAmount: it.baseAmount,
        discount: it.discount,
        paidAmount: it.paidAmount,
        remainingDue: it.remainingDue,
        discountReasons: it.discountReason ? [it.discountReason] : []
      };
    }
  });
  if (curRun) {
    grouped.push(formatSchoolRun(curRun));
  }

  otherItems.forEach(it => {
    let period = it.period;
    if (!period) {
      if (it.month) {
        period = it.year ? `${it.month} ${it.year}` : it.month;
      } else {
        period = '–';
      }
    }
    grouped.push({
      type: it.type,
      period: period,
      count: 1,
      baseAmount: it.baseAmount,
      discount: it.discount,
      paidAmount: it.paidAmount,
      amount: it.paidAmount,
      remainingDue: it.remainingDue,
      discountReason: it.discountReason || '',
      label: `${it.type} (${period})`
    });
  });

  return grouped;
}

function renderAllStudentsOverview() {
  const clsEl = document.getElementById('fe_cl');
  const cls = clsEl ? clsEl.value : '';
  const selMo = document.getElementById('fe_mo')?.value || 'April';
  const selYr = parseInt(document.getElementById('fe_yr')?.value) || 2026;
  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';

  // Hide single student 12-month overview card
  render12MonthSessionOverview(null);

  const eligibleStudents = (DB.students || []).filter(s => 
    s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni'
  );
  const roster = cls ? eligibleStudents.filter(s => s.cls === cls) : eligibleStudents;

  // Calculate roster totals across all active students
  let grandTot = 0;
  let grandPaid = 0;
  let grandDue = 0;
  let grandCurSessionDue = 0;
  let grandPrevArrears = 0;

  roster.forEach(st => {
    grandCurSessionDue += calcStudentCurrentSessionDue(st, curSess);
    grandPrevArrears += calcStudentPreviousArrears(st, curSess);
  });
  const grandCombined = grandCurSessionDue + grandPrevArrears;

  const rosterData = roster.map(st => {
    const isValid = isPeriodValidForStudent(st, selMo, selYr);
    if (!isValid) {
      return {
        student: st,
        tot: 0,
        paid: 0,
        due: 0,
        statusChip: '<span class="chip cgr" style="font-size:10px">Outside Session</span>'
      };
    }

    const fees = initFeeLedger(st, selMo, selYr).filter(f => f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee');
    const tot = fees.reduce((a, f) => a + (Number(f.amount) || 0), 0);
    const paid = fees.filter(f => f.paid).reduce((a, f) => a + (Number(f.amount) || 0), 0) +
      fees.filter(f => !f.paid && f.partialPaid > 0).reduce((a, f) => a + (Number(f.partialPaid) || 0), 0);
    const due = Math.max(0, tot - paid);

    grandTot += tot;
    grandPaid += paid;
    grandDue += due;

    let chip = '';
    if (tot === 0) chip = '<span class="chip cgr" style="font-size:10px">No Fee</span>';
    else if (due === 0) chip = '<span class="chip cg" style="font-size:10px">Paid ✓</span>';
    else if (paid > 0) chip = `<span class="chip cy" style="font-size:10px">Partial (₹${due.toLocaleString('en-IN')})</span>`;
    else chip = '<span class="chip cr" style="font-size:10px">Due</span>';

    return {
      student: st,
      tot,
      paid,
      due,
      statusChip: chip
    };
  });

  // Update 4 Summary Cards
  document.getElementById('fe-t').textContent = '₹' + grandTot.toLocaleString('en-IN');
  const tSub = document.getElementById('fe-t-sub');
  if (tSub) tSub.textContent = `Paid: ₹${grandPaid.toLocaleString('en-IN')} · Due: ₹${grandDue.toLocaleString('en-IN')}`;

  document.getElementById('fe-d').textContent = '₹' + grandCurSessionDue.toLocaleString('en-IN');
  const dSub = document.getElementById('fe-d-sub');
  if (dSub) dSub.textContent = `Session ${curSess} (${roster.length} students)`;

  const arrEl = document.getElementById('fe-arr');
  if (arrEl) arrEl.textContent = '₹' + grandPrevArrears.toLocaleString('en-IN');
  const arrSub = document.getElementById('fe-arr-sub');
  if (arrSub) arrSub.textContent = grandPrevArrears > 0 ? 'Carried forward arrears' : 'No prior arrears ✓';

  const combEl = document.getElementById('fe-comb');
  if (combEl) combEl.textContent = '₹' + grandCombined.toLocaleString('en-IN');
  const combSub = document.getElementById('fe-comb-sub');
  if (combSub) combSub.textContent = 'Total Outstanding Roster';

  // Compatibility elements
  const pEl = document.getElementById('fe-p');
  if (pEl) pEl.textContent = '₹' + grandPaid.toLocaleString('en-IN');
  const admStatEl = document.getElementById('fe-adm-stat');
  if (admStatEl) admStatEl.textContent = `${roster.length} Students`;

  const scopeLabel = cls ? `Class ${clL(cls)}` : 'All Classes';
  const thead = document.querySelector('#feLed')?.closest('table')?.querySelector('thead');
  if (thead) {
    thead.innerHTML = `<tr><th style="padding:6px 10px">Adm No</th><th style="padding:6px 10px">Student Name</th><th style="padding:6px 10px">Class</th><th style="padding:6px 10px;text-align:right">Configured</th><th style="padding:6px 10px;text-align:right">Paid</th><th style="padding:6px 10px;text-align:right">Pending Due</th><th style="padding:6px 10px;text-align:center">Status</th><th style="padding:6px 10px;text-align:center">Action</th></tr>`;
  }
  const ledCardTitle = document.querySelector('#feLed')?.closest('.card')?.querySelector('.ch h3');
  if (ledCardTitle) ledCardTitle.textContent = `Student Fee Collection Roster (${scopeLabel} · ${selMo} ${selYr})`;

  if (!rosterData.length) {
    document.getElementById('feLed').innerHTML = `<tr><td colspan="8" class="empty">No active students found in ${scopeLabel}.</td></tr>`;
  } else {
    document.getElementById('feLed').innerHTML = rosterData.map(r => `
      <tr>
        <td><strong>${r.student.admno}</strong></td>
        <td>
          <strong>${r.student.name}</strong>
          <div style="font-size:10.5px;color:var(--txt2)">Father: ${r.student.father || '–'}</div>
        </td>
        <td>${clL(r.student.cls)} (Sec ${r.student.section || 'A'})</td>
        <td style="text-align:right;font-weight:600">₹${r.tot.toLocaleString('en-IN')}</td>
        <td style="text-align:right;font-weight:600;color:var(--grn)">₹${r.paid.toLocaleString('en-IN')}</td>
        <td style="text-align:right;font-weight:700;color:${r.due > 0 ? 'var(--red)' : 'var(--txt2)'}">₹${r.due.toLocaleString('en-IN')}</td>
        <td style="text-align:center">${r.statusChip}</td>
        <td style="text-align:center">
          <div style="display:flex;gap:4px;justify-content:center">
            <button class="btn bs bsm" onclick="selectStudentForPayment(${r.student.id})" style="font-size:11px;padding:3px 8px" title="Collect fee for ${r.student.name}">⚡ Collect Fee</button>
            <button class="btn bo bsm" onclick="openStudentFeeDetailsModal(${r.student.id})" style="font-size:11px;padding:3px 7px" title="View Fee Details">👤</button>
          </div>
        </td>
      </tr>
    `).join('');
  }

  renderAllStudentsHistory(roster);
}

function renderAllStudentsHistory(roster) {
  const rosterIds = new Set(roster.map(s => s.id));
  const rosterAdms = new Set(roster.map(s => String(s.admno)));

  const matchingPayments = (DB.payments || []).filter(p => 
    rosterIds.has(p.studentId) || rosterAdms.has(String(p.admno))
  ).sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  const theadEl = document.getElementById('feHistThead') || document.querySelector('#feHistTb')?.closest('table')?.querySelector('thead');
  if (theadEl) {
    theadEl.innerHTML = `<tr>
      <th style="padding:6px 10px;white-space:nowrap;width:95px">Date</th>
      <th style="padding:6px 10px;white-space:nowrap;width:125px">Receipt #</th>
      <th style="padding:6px 10px;white-space:nowrap;min-width:130px">Student</th>
      <th style="padding:6px 10px;min-width:140px">Month/Period</th>
      <th style="padding:6px 10px;white-space:nowrap;min-width:90px">Fee Category</th>
      <th style="padding:6px 10px;white-space:nowrap;width:65px">Mode</th>
      <th style="padding:6px 10px;white-space:nowrap;width:85px;text-align:right">Amount</th>
      <th style="padding:6px 10px;white-space:nowrap;width:70px;text-align:center">Status</th>
      <th style="padding:6px 10px;white-space:nowrap;width:130px;text-align:center">Action</th>
    </tr>`;
  }

  const hTb = document.getElementById('feHistTb');
  if (!hTb) return;

  if (!matchingPayments.length) {
    hTb.innerHTML = '<tr><td colspan="9" class="empty">No past payments recorded for selected students</td></tr>';
    return;
  }

  hTb.innerHTML = matchingPayments.slice(0, 50).map(p => {
    const isVoid = p.reversed;
    const statusBadge = isVoid
      ? `<span class="chip cr" style="font-size:10px">VOID</span>`
      : `<span class="chip cg" style="font-size:10px">Paid ✓</span>`;

    let displayPeriod = p.period;
    if (Array.isArray(p.items) && p.items.length > 0) {
      const g = groupReceiptItems(p.items);
      displayPeriod = g.map(it => `${it.type} (${it.period})`).join(', ');
    }

    return `<tr>
      <td style="white-space:nowrap">${p.date || '–'}</td>
      <td style="white-space:nowrap"><strong style="color:${isVoid ? 'var(--red)' : 'var(--blu)'}">${p.receiptNo}</strong></td>
      <td style="white-space:nowrap"><strong>${p.studentName}</strong> <span style="font-size:10.5px;color:var(--txt2)">(${p.admno})</span></td>
      <td style="min-width:140px;line-height:1.4">${displayPeriod || '–'}</td>
      <td style="white-space:nowrap">${p.category || 'School Fee'}</td>
      <td style="white-space:nowrap">${p.mode || 'Cash'}</td>
      <td style="white-space:nowrap;text-align:right;font-weight:700;color:${isVoid ? 'var(--txt2)' : 'var(--grn)'};${isVoid ? 'text-decoration:line-through' : ''}">₹${(Number(p.amount) || 0).toLocaleString('en-IN')}</td>
      <td style="white-space:nowrap;text-align:center">${statusBadge}</td>
      <td style="white-space:nowrap;text-align:center">
        <button class="btn bo bsm" onclick="showReceiptModal('${p.receiptNo}')" title="Preview receipt" style="font-size:11px;padding:3px 7px">🧾</button>
        <button class="btn bo bsm" onclick="printReceiptByNumber('${p.receiptNo}', 'a4')" title="Print formal A4 receipt" style="font-size:11px;padding:3px 7px">🖨 Print</button>
      </td>
    </tr>`;
  }).join('');
}

function renderStudentPaymentHistory(s) {
  let receiptMap = {};

  (DB.payments || []).filter(p => p.studentId === s.id || String(p.admno) === String(s.admno)).forEach(p => {
    let displayPeriod = p.period;
    if (Array.isArray(p.items) && p.items.length > 0) {
      const g = groupReceiptItems(p.items);
      displayPeriod = g.map(it => `${it.type} (${it.period})`).join(', ');
    }
    receiptMap[p.receiptNo] = {
      receiptNo: p.receiptNo,
      date: p.date || '–',
      mode: p.mode || 'Cash',
      period: displayPeriod || p.month || '–',
      category: p.category || 'School Fee',
      total: Number(p.amount) || 0,
      reversed: p.reversed === true
    };
  });

  Object.entries(DB.fees || {}).forEach(([k, arr]) => {
    if (!k.startsWith(s.id + '_') || !Array.isArray(arr)) return;
    const parts = k.split('_');
    const mo = parts[1], yr = parts[2];
    arr.filter(f => f.paid).forEach((f, idx) => {
      const rNo = f.receiptNo || ('REC-LEGACY-' + k + '-' + idx);
      if (!receiptMap[rNo]) {
        receiptMap[rNo] = {
          receiptNo: f.receiptNo || '–',
          date: f.date || '–',
          mode: f.mode || 'Cash',
          period: `${mo} ${yr}`,
          category: f.type,
          total: Number(f.amount) || 0,
          reversed: false
        };
      }
    });
  });

  const theadEl = document.getElementById('feHistThead') || document.querySelector('#feHistTb')?.closest('table')?.querySelector('thead');
  if (theadEl) {
    theadEl.innerHTML = `<tr>
      <th style="padding:6px 10px;white-space:nowrap;width:95px">Date</th>
      <th style="padding:6px 10px;white-space:nowrap;width:125px">Receipt #</th>
      <th style="padding:6px 10px;min-width:140px">Month/Period</th>
      <th style="padding:6px 10px;white-space:nowrap;min-width:90px">Fee Category</th>
      <th style="padding:6px 10px;white-space:nowrap;width:65px">Mode</th>
      <th style="padding:6px 10px;white-space:nowrap;width:85px;text-align:right">Amount</th>
      <th style="padding:6px 10px;white-space:nowrap;width:70px;text-align:center">Status</th>
      <th style="padding:6px 10px;white-space:nowrap;width:130px;text-align:center">Action</th>
    </tr>`;
  }

  const histRows = Object.values(receiptMap).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const hTb = document.getElementById('feHistTb');
  if (!hTb) return;
  if (!histRows.length) {
    hTb.innerHTML = '<tr><td colspan="8" class="empty">No past payments recorded for this student</td></tr>';
  } else {
    hTb.innerHTML = histRows.map(r => {
      const isVoid = r.reversed;
      const statusBadge = isVoid
        ? `<span class="chip cr" style="font-size:10px">VOID</span>`
        : `<span class="chip cg" style="font-size:10px">Paid ✓</span>`;

      return `<tr>
        <td style="white-space:nowrap">${r.date}</td>
        <td style="white-space:nowrap"><strong style="color:${isVoid ? 'var(--red)' : 'var(--blu)'}">${r.receiptNo}</strong></td>
        <td style="min-width:140px;line-height:1.4">${r.period}</td>
        <td style="white-space:nowrap">${r.category}</td>
        <td style="white-space:nowrap">${r.mode}</td>
        <td style="white-space:nowrap;text-align:right;font-weight:700;color:${isVoid ? 'var(--txt2)' : 'var(--grn)'};${isVoid ? 'text-decoration:line-through' : ''}">₹${r.total.toLocaleString('en-IN')}</td>
        <td style="white-space:nowrap;text-align:center">${statusBadge}</td>
        <td style="white-space:nowrap;text-align:center">
          <button class="btn bo bsm" onclick="showReceiptModal('${r.receiptNo}')" title="Preview receipt" style="font-size:11px;padding:3px 7px">🧾 Receipt</button>
          <button class="btn bo bsm" onclick="printReceiptByNumber('${r.receiptNo}', 'a4')" title="Print formal A4 receipt" style="font-size:11px;padding:3px 7px">🖨 Print</button>
        </td>
      </tr>`;
    }).join('');
  }
}

function renderFeD() {
  if (!curFSid) {
    const activeMo = document.getElementById('fe_mo')?.value || 'April';
    const activeYr = document.getElementById('fe_yr')?.value || '2026';
    document.getElementById('fe-t').textContent = '₹0';
    document.getElementById('fe-d').textContent = '₹0';
    if (document.getElementById('fe-arr')) document.getElementById('fe-arr').textContent = '₹0';
    if (document.getElementById('fe-comb')) document.getElementById('fe-comb').textContent = '₹0';
    if (document.getElementById('fe-t-sub')) document.getElementById('fe-t-sub').textContent = '–';
    if (document.getElementById('fe-d-sub')) document.getElementById('fe-d-sub').textContent = '–';
    if (document.getElementById('fe-arr-sub')) document.getElementById('fe-arr-sub').textContent = '–';
    if (document.getElementById('fe-comb-sub')) document.getElementById('fe-comb-sub').textContent = '–';
    if (document.getElementById('fe-p')) document.getElementById('fe-p').textContent = '₹0';
    if (document.getElementById('fe-adm-stat')) document.getElementById('fe-adm-stat').textContent = '–';

    const thead = document.querySelector('#feLed')?.closest('table')?.querySelector('thead');
    if (thead) thead.innerHTML = `<tr><th style="padding:6px 10px">Fee Category</th><th style="padding:6px 10px">Amount</th><th style="padding:6px 10px">Status</th><th style="padding:6px 10px">Receipt #</th><th style="padding:6px 10px">Date</th><th style="padding:6px 10px">Action</th></tr>`;
    document.getElementById('feLed').innerHTML = `<tr><td colspan="6" class="empty">Selected Fee Month: <strong>${activeMo} ${activeYr}</strong>. Please select Class and Student above to view monthly fee ledger.</td></tr>`;
    document.getElementById('feHistTb').innerHTML = `<tr><td colspan="8" class="empty">Select Class and Student above to view payment history.</td></tr>`;
    return;
  }

  if (curFSid === 'all') {
    renderAllStudentsOverview();
    return;
  }

  const s = DB.students.find(x => x.id === curFSid);
  if (!s) {
    return;
  }

  // Restore single student table header
  const thead = document.querySelector('#feLed')?.closest('table')?.querySelector('thead');
  if (thead) thead.innerHTML = `<tr><th style="padding:6px 10px">Fee Category</th><th style="padding:6px 10px">Amount</th><th style="padding:6px 10px">Status</th><th style="padding:6px 10px">Receipt #</th><th style="padding:6px 10px">Date</th><th style="padding:6px 10px">Action</th></tr>`;

  const appActiveSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const studentSess = s.session || appActiveSess;
  const curSess = studentSess;
  const [startY] = parseSessionYears(studentSess);
  const selMo = document.getElementById('fe_mo')?.value || 'April';
  const selYr = parseInt(document.getElementById('fe_yr')?.value) || startY;
  const enrollments = getStudentEnrollments(s);

  const mIdx = MONTHS_LIST.indexOf(selMo);
  const feeStartY = (mIdx < 9) ? selYr : selYr - 1;
  const feeSess = `${feeStartY}–${String(feeStartY + 1).slice(-2)}`;
  const feeSessAlt = `${feeStartY}-${String(feeStartY + 1).slice(-2)}`;

  const isInSession = (studentSess === feeSess || studentSess === feeSessAlt) ||
    enrollments.some(e => e.session === feeSess || e.session === feeSessAlt) ||
    isFeeInAcademicSession(selMo, selYr, appActiveSess);

  const isValidPeriod = isPeriodValidForStudent(s, selMo, selYr);

  // Student-level total outstanding due across all applicable unpaid obligations
  const curSessionDue = calcStudentCurrentSessionDue(s, studentSess);
  const prevArrears = calcStudentPreviousArrears(s, studentSess);
  const totalOutstanding = curSessionDue + prevArrears;

  const updateSummaryCards = (tot, paid) => {
    const rem = Math.max(0, tot - paid);
    // Card 1: Selected Month Fee
    const tEl = document.getElementById('fe-t');
    if (tEl) tEl.textContent = '₹' + tot.toLocaleString('en-IN');
    const tSub = document.getElementById('fe-t-sub');
    if (tSub) {
      if (tot === 0) {
        tSub.textContent = 'No fee scheduled';
      } else if (paid >= tot) {
        tSub.innerHTML = '<span style="color:var(--grn);font-weight:600">Paid ✓</span>';
      } else if (paid > 0) {
        tSub.innerHTML = `<span style="color:var(--grn)">Paid: ₹${paid.toLocaleString('en-IN')}</span> · <span style="color:var(--red)">Due: ₹${rem.toLocaleString('en-IN')}</span>`;
      } else {
        tSub.innerHTML = `<span style="color:var(--red)">Unpaid: ₹${tot.toLocaleString('en-IN')}</span>`;
      }
    }

    // Card 2: Current Session Due
    const dueEl = document.getElementById('fe-d');
    if (dueEl) dueEl.textContent = '₹' + curSessionDue.toLocaleString('en-IN');
    const dSub = document.getElementById('fe-d-sub');
    if (dSub) {
      dSub.textContent = curSessionDue === 0 ? 'All current dues clear ✓' : `Session ${studentSess} (up to ${selMo})`;
    }

    // Card 3: Previous Session Arrears
    const arrEl = document.getElementById('fe-arr');
    if (arrEl) arrEl.textContent = '₹' + prevArrears.toLocaleString('en-IN');
    const arrSub = document.getElementById('fe-arr-sub');
    if (arrSub) {
      arrSub.textContent = prevArrears === 0 ? 'No prior arrears ✓' : 'Carried forward';
    }

    // Card 4: Combined Balance
    const combEl = document.getElementById('fe-comb');
    if (combEl) combEl.textContent = '₹' + totalOutstanding.toLocaleString('en-IN');
    const combSub = document.getElementById('fe-comb-sub');
    if (combSub) {
      combSub.textContent = totalOutstanding === 0 ? 'Zero balance due ✓' : (prevArrears > 0 ? `Curr ₹${curSessionDue.toLocaleString('en-IN')} + Arrears ₹${prevArrears.toLocaleString('en-IN')}` : 'Total payable balance');
    }

    // Compatibility elements
    const pEl = document.getElementById('fe-p');
    if (pEl) pEl.textContent = '₹' + paid.toLocaleString('en-IN');
  };

  // If selected period is not valid for student, show clean empty state
  if (!isValidPeriod || (!isInSession && (!DB.fees[`${s.id}_${selMo}_${selYr}`] || DB.fees[`${s.id}_${selMo}_${selYr}`].length === 0))) {
    updateSummaryCards(0, 0);
    const admStatEl = document.getElementById('fe-adm-stat');
    if (admStatEl) admStatEl.textContent = '–';

    document.getElementById('feLed').innerHTML = `<tr><td colspan="6" class="empty" style="padding:22px;text-align:center;color:var(--txt2)">
      <div style="font-size:24px;margin-bottom:6px">📅</div>
      <strong>No active fee obligations for ${selMo} ${selYr}</strong>
      <div style="font-size:11.5px;margin-top:4px">Student ${s.name} (Adm: ${s.admno}) has no fee schedule configured for this period. Active session is ${studentSess}.</div>
    </td></tr>`;

    renderStudentPaymentHistory(s);
    return;
  }

  const fees = initFeeLedger(s);
  const enabledFees = fees.filter(f => f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee');
  const tot = enabledFees.reduce((a, f) => a + (Number(f.amount) || 0), 0);
  const paid = enabledFees.filter(f => f.paid).reduce((a, f) => a + (Number(f.amount) || 0), 0) +
    enabledFees.filter(f => !f.paid && f.partialPaid > 0).reduce((a, f) => a + (Number(f.partialPaid) || 0), 0);

  updateSummaryCards(tot, paid);

  // Admission status for student and active/selected session
  const admStat = getStudentAdmissionFeeStatus(s.id, studentSess);
  const admStatus = admStat.label;
  const admStatEl = document.getElementById('fe-adm-stat');
  if (admStatEl) admStatEl.textContent = admStatus;

  // Selected Month rows only - clean, no grouped overdue blocks or extra panels
  let ledgerHtml = '';
  if (enabledFees.length === 0) {
    ledgerHtml = `<tr><td colspan="6" class="empty">No fee obligations found for ${selMo} ${selYr}.</td></tr>`;
  } else {
    ledgerHtml = enabledFees.map((f, i) => {
      const isPaid = f.paid === true;
      const periodStatus = getFeePeriodStatus(f, selMo, selYr, curSess);
      const statusChip = `<span class="chip ${periodStatus.chipClass}">${periodStatus.label}</span>`;
      return `<tr>
        <td><strong>${f.type}</strong></td>
        <td>₹${Number(f.amount).toLocaleString('en-IN')}</td>
        <td>${statusChip}</td>
        <td>${f.receiptNo || '–'}</td>
        <td>${f.date || '–'}</td>
        <td>${!isPaid ?
          `<button class="btn bs bsm" onclick="openPay(${i})">💳 Collect</button>` :
          `<button class="btn bo bsm" onclick="showSingleReceipt(${i})">🧾 Receipt</button>`
        }</td>
      </tr>`;
    }).join('');
  }

  document.getElementById('feLed').innerHTML = ledgerHtml;
  renderStudentPaymentHistory(s);
}

let spManualReceived = false;

// Simple Single Payment Modal Logic
function openPay(idx) {
  if (!curFSid || curFSid === 'all') return;
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;

  const mo = document.getElementById('fe_mo')?.value || 'April';
  const yr = document.getElementById('fe_yr')?.value || '2026';
  const feeKey = `${s.id}_${mo}_${yr}`;

  // Synchronize fee ledger with effective configured fees
  initFeeLedger(s, mo, yr);

  const allFees = (DB.fees[feeKey] || []).filter(x => x.enabled !== false && x.type !== 'Van Fee' && x.type !== 'Transport Fee');
  const f = allFees[idx];
  if (!f) return;

  curPayFeeIndex = idx;
  spManualReceived = false;
  const baseAmt = Number(f.amount) || 0;
  const remainingDue = (f.partialRemaining !== undefined && f.partialRemaining > 0)
    ? Number(f.partialRemaining)
    : (f.paid ? 0 : baseAmt);

  const displayPeriod = `${mo} ${yr}`;

  document.getElementById('payB').innerHTML = `
    <div style="background:var(--bg);border-radius:8px;padding:12px 14px;margin-bottom:12px">
      <div style="font-size:11px;color:var(--txt2)">Student Details</div>
      <div style="font-weight:700;font-size:14px;margin-top:2px">${s.name} (Adm: ${s.admno})</div>
      <div style="font-size:11.5px;color:var(--txt2)">${clL(s.cls)} (Sec ${s.section || 'A'}) | Father: ${s.father || '–'} | Billing Period: <strong>${displayPeriod}</strong></div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
      <div style="background:var(--rl);border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:10.5px;color:var(--red);margin-bottom:2px">Fee Category</div>
        <div style="font-weight:700;font-size:13.5px">${f.type}</div>
      </div>
      <div style="background:var(--gl);border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:10.5px;color:var(--grn);margin-bottom:2px">Amount Due</div>
        <div style="font-weight:700;font-size:18px;color:var(--grn)">₹${remainingDue.toLocaleString('en-IN')}</div>
      </div>
    </div>

    <!-- Optional Adjustments: Late Fee & Discount -->
    <div style="background:#fff;border:1px solid var(--bdr);border-radius:8px;padding:10px 12px;margin-bottom:12px">
      <div style="font-size:11.5px;font-weight:700;margin-bottom:8px">Adjustments (Optional):</div>
      <div class="g2" style="gap:10px;margin-bottom:6px">
        <div class="fg">
          <label style="font-size:11px">Late Fee (₹)</label>
          <input type="number" id="sp_late_fee" value="0" min="0" oninput="calcSinglePayBreakdown()" style="padding:4px 8px;font-size:12px">
        </div>
        <div class="fg">
          <label style="font-size:11px">Concession / Discount (₹)</label>
          <input type="number" id="sp_disc_val" value="0" min="0" oninput="calcSinglePayBreakdown()" style="padding:4px 8px;font-size:12px">
        </div>
      </div>
      <div class="fg" style="margin-top:4px">
        <label style="font-size:11px">Discount Reason <span style="color:var(--txt2);font-weight:normal">(Required if Discount &gt; 0)</span></label>
        <input type="text" id="sp_disc_reason" list="sp_disc_reasons" placeholder="e.g. Sibling concession, Financial assistance" style="padding:4px 8px;font-size:12px">
        <datalist id="sp_disc_reasons">
          <option value="Financial assistance">
          <option value="Sibling concession">
          <option value="Principal-approved concession">
          <option value="Special concession">
          <option value="Staff ward concession">
          <option value="Other">
        </datalist>
      </div>
    </div>

    <!-- Payment Date, Mode, & Amount Received -->
    <div style="background:var(--bg);border-radius:8px;padding:10px 12px;margin-bottom:12px">
      <div class="g2" style="gap:10px;margin-bottom:8px">
        <div class="fg">
          <label style="font-size:11px">Payment Date</label>
          <input type="date" id="pay_dt" value="${new Date().toISOString().split('T')[0]}" style="padding:4px 8px;font-size:12px">
        </div>
        <div class="fg">
          <label style="font-size:11px">Payment Method</label>
          <select id="pay_md" style="padding:4px 8px;font-size:12px">
            <option>Cash</option>
            <option>UPI</option>
            <option>Bank Transfer</option>
            <option>Cheque</option>
            <option>Other</option>
          </select>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px">
        <div>
          <div style="font-size:11px;font-weight:700;color:var(--txt)">Net Payable:</div>
          <div style="font-size:16px;font-weight:700;color:var(--red)" id="sp_net_payable">₹${remainingDue.toLocaleString('en-IN')}</div>
        </div>
        <div style="text-align:right">
          <label style="font-size:11px;font-weight:700">Amount Received (₹):</label>
          <input type="number" id="sp_amt_received" value="${remainingDue}" min="0" oninput="spManualReceived=true;calcSinglePayBreakdown()" style="width:110px;padding:4px 8px;font-size:14px;font-weight:700;border:1.5px solid var(--grn);border-radius:4px;text-align:right">
        </div>
      </div>
      <div id="sp_feedback_banner" style="margin-top:8px;font-size:11.5px;font-weight:600"></div>
    </div>`;

  openM('payM');
  calcSinglePayBreakdown();
}

function calcSinglePayBreakdown() {
  if (curPayFeeIndex === null || !curFSid) return;
  const s = DB.students.find(x => x.id === curFSid);
  const mo = document.getElementById('fe_mo')?.value || 'April';
  const yr = document.getElementById('fe_yr')?.value || '2026';
  const key = `${s.id}_${mo}_${yr}`;
  const fees = (DB.fees[key] || []).filter(f => f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee');
  const f = fees[curPayFeeIndex];
  if (!f) return;

  const baseAmt = Number(f.amount) || 0;
  const remainingDue = (f.partialRemaining !== undefined && f.partialRemaining > 0) ? Number(f.partialRemaining) : (f.paid ? 0 : baseAmt);
  const lateFee = Math.max(0, parseFloat(document.getElementById('sp_late_fee')?.value) || 0);
  const discVal = Math.max(0, parseFloat(document.getElementById('sp_disc_val')?.value) || 0);

  const netPayable = Math.max(0, remainingDue + lateFee - discVal);
  const netEl = document.getElementById('sp_net_payable');
  if (netEl) netEl.textContent = '₹' + netPayable.toLocaleString('en-IN');

  const amtReceivedInp = document.getElementById('sp_amt_received');
  if (amtReceivedInp && !spManualReceived) {
    amtReceivedInp.value = netPayable;
  }

  const amtReceived = parseFloat(amtReceivedInp?.value);
  const validReceived = !isNaN(amtReceived) ? Math.max(0, amtReceived) : netPayable;
  const remBalance = Math.max(0, netPayable - validReceived);

  const feedbackEl = document.getElementById('sp_feedback_banner');
  if (feedbackEl) {
    if (netPayable === 0 && validReceived === 0) {
      feedbackEl.style.color = 'var(--grn)';
      feedbackEl.textContent = '✓ 100% Fee Waived via discount. Remaining balance: ₹0.';
    } else if (remBalance > 0) {
      feedbackEl.style.color = '#d35400';
      feedbackEl.textContent = `⚠️ Partial Payment: Remaining balance ₹${remBalance.toLocaleString('en-IN')} will stay due.`;
    } else {
      feedbackEl.style.color = 'var(--grn)';
      feedbackEl.textContent = '✓ Full payment confirmed.';
    }
  }
}

let isPaymentProcessing = false;

async function procPay() {
  if (isPaymentProcessing) return;
  if (curPayFeeIndex === null || !curFSid) return;
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;

  const mo = document.getElementById('fe_mo')?.value || 'April';
  const yr = document.getElementById('fe_yr')?.value || '2026';
  const key = `${s.id}_${mo}_${yr}`;
  const allFees = (DB.fees[key] || []).filter(f => f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee');
  const f = allFees[curPayFeeIndex];

  if (!f) return;
  if (f.paid) {
    toast('Payment has already been confirmed!', 'warning');
    return;
  }

  const payBtn = document.getElementById('payConfirmBtn');
  if (payBtn) {
    payBtn.disabled = true;
    payBtn.textContent = 'Processing...';
  }
  isPaymentProcessing = true;
  let txSnapshot = null;
  try {

  const baseAmt = Number(f.amount) || 0;
  const priorDiscount = Number(f.discount) || 0;
  const priorPaid = (f.partialPaid !== undefined && f.partialPaid !== null)
    ? Number(f.partialPaid)
    : (f.paid ? Math.max(0, baseAmt - priorDiscount) : 0);

  const remainingDue = (f.partialRemaining !== undefined && f.partialRemaining > 0)
    ? Number(f.partialRemaining)
    : Math.max(0, baseAmt - priorDiscount - priorPaid);

  const lateFee = Math.max(0, parseFloat(document.getElementById('sp_late_fee')?.value) || 0);
  const discVal = Math.max(0, parseFloat(document.getElementById('sp_disc_val')?.value) || 0);
  const discReason = document.getElementById('sp_disc_reason')?.value?.trim() || '';

  if (discVal > (remainingDue + lateFee)) {
    toast(`Discount cannot exceed total payable fee amount (₹${remainingDue + lateFee})!`, 'warning');
    return;
  }

  if (discVal > 0 && !discReason) {
    toast('Please provide a discount reason for the concession.', 'warning');
    return;
  }

  const netPayable = Math.max(0, remainingDue + lateFee - discVal);
  const amtReceivedRaw = document.getElementById('sp_amt_received')?.value;
  let amtReceived = netPayable;
  if (amtReceivedRaw !== undefined && amtReceivedRaw !== '') {
    const parsedAmt = parseFloat(amtReceivedRaw);
    if (!isNaN(parsedAmt)) {
      if (parsedAmt < 0) {
        toast('Amount received cannot be negative!', 'warning');
        return;
      }
      if (parsedAmt > netPayable) {
        toast(`Amount received cannot exceed net payable amount (₹${netPayable})!`, 'warning');
        return;
      }
      amtReceived = parsedAmt;
    }
  }
  const dt = document.getElementById('pay_dt')?.value || new Date().toISOString().split('T')[0];
  const md = document.getElementById('pay_md')?.value || 'Cash';

  const mIdxCheck = MONTHS_LIST.indexOf(mo);
  const feeStartYCheck = (mIdxCheck < 9) ? parseInt(yr, 10) : parseInt(yr, 10) - 1;
  const derivedSessCheck = `${feeStartYCheck}–${String(feeStartYCheck + 1).slice(-2)}`;
  const targetSessCheck = (s.session && isFeeInAcademicSession(mo, yr, s.session)) ? s.session : derivedSessCheck;

  if (typeof isHistoricalSession === 'function' && isHistoricalSession(targetSessCheck)) {
    toast(`Session ${targetSessCheck} is a protected historical session and cannot be modified directly.`, 'warning');
    return;
  }

  const txFingerprint = `${s.id}::${amtReceived}::${key}:${f.type}:${baseAmt}`;
  const nowTs = Date.now();
  if (_lastPaymentSubmission &&
      _lastPaymentSubmission.fingerprint === txFingerprint &&
      (nowTs - _lastPaymentSubmission.timestamp < 4000)) {
    toast('Duplicate payment submission prevented. Please wait a moment.', 'warning');
    return;
  }

  // Atomic snapshot before mutating DB.fees, DB.payments, or DB.nextReceiptSeq
  txSnapshot = {
    feesJson: JSON.stringify(DB.fees || {}),
    paymentsJson: JSON.stringify(DB.payments || []),
    nextReceiptSeq: DB.nextReceiptSeq
  };

  const receiptNo = getNextReceiptNumber();

  // Discount is waived amount, amtReceived is actual money collected
  const newCumulativeDiscount = priorDiscount + discVal;
  const newCumulativePaid = priorPaid + amtReceived;
  const totalPayableFee = baseAmt + lateFee;
  const newRemainingDue = Math.max(0, totalPayableFee - newCumulativeDiscount - newCumulativePaid);

  f.date = dt;
  f.mode = (netPayable === 0 && amtReceived === 0) ? 'Waived' : md;
  f.receiptNo = receiptNo;
  f.discount = newCumulativeDiscount;
  if (discReason) f.discountReason = discReason;
  f.partialPaid = newCumulativePaid;
  f.partialRemaining = newRemainingDue;
  if (lateFee > 0) f.lateFee = (Number(f.lateFee) || 0) + lateFee;

  let paymentStatus = 'FULL PAYMENT';
  let receiptDescription = '';

  if (newRemainingDue === 0) {
    f.paid = true;
    if (netPayable === 0 && amtReceived === 0) {
      paymentStatus = 'FEE WAIVED';
      receiptDescription = `Fee completely waived via authorized discount for ${f.type} (${mo} ${yr}). Remaining amount due: ₹0.`;
    } else {
      paymentStatus = 'FULL PAYMENT';
      receiptDescription = `Full payment received for ${f.type} (${mo} ${yr}). Remaining amount due: ₹0.`;
    }
  } else {
    f.paid = false;
    paymentStatus = 'PARTIAL PAYMENT';
    receiptDescription = `Partial payment received for ${f.type} (${mo} ${yr}). Remaining amount due: ₹${newRemainingDue.toLocaleString('en-IN')}.`;
  }

  // Record payment in DB.payments
  const mIdx = MONTHS_LIST.indexOf(mo);
  const feeStartY = (mIdx < 9) ? parseInt(yr) : parseInt(yr) - 1;
  const derivedSess = `${feeStartY}–${String(feeStartY + 1).slice(-2)}`;
  const paymentSess = (s.session && isFeeInAcademicSession(mo, yr, s.session)) ? s.session : derivedSess;

  if (!DB.payments) DB.payments = [];
  DB.payments.push({
    receiptNo: receiptNo,
    studentId: s.id,
    studentName: s.name,
    admno: s.admno,
    cls: s.cls,
    section: s.section || 'A',
    amount: amtReceived,
    baseSubtotal: baseAmt,
    lateFee: lateFee,
    discountAmt: discVal,
    discountReason: discReason,
    mode: md,
    date: dt,
    category: f.type,
    period: `${mo} ${yr}`,
    session: paymentSess,
    paymentStatus: paymentStatus,
    receiptDescription: receiptDescription,
    totalRemainingDue: newRemainingDue,
    items: [{
      month: mo,
      year: parseInt(yr),
      type: f.type,
      baseAmount: baseAmt,
      discount: discVal,
      discountReason: discReason,
      lateFee: lateFee,
      netPayable: netPayable,
      paidAmount: amtReceived,
      remainingDue: newRemainingDue,
      period: `${mo} ${yr}`,
      feeKey: key
    }],
    reversed: false,
    voidReason: '',
    voidDate: ''
  });

    const saveOk = await saveDB(true);
    if (saveOk !== true) {
      throw new Error('Failed to persist payment to database.');
    }
    _lastPaymentSubmission = { fingerprint: txFingerprint, timestamp: Date.now() };
    closeM('payM');

    renderFeD();
    logActivity('Payment Recorded', `Collected ₹${amtReceived} for ${s.name} - Receipt #${receiptNo} (${paymentStatus})`);
    toast(`Payment confirmed successfully! Receipt #${receiptNo}`, 'success');

    showReceiptModal(receiptNo);
  } catch (err) {
    console.error('[Fee Safety] Single-row payment failed, rolling back:', err);
    if (txSnapshot) {
      DB.fees = JSON.parse(txSnapshot.feesJson);
      DB.payments = JSON.parse(txSnapshot.paymentsJson);
      DB.nextReceiptSeq = txSnapshot.nextReceiptSeq;
      invalidatePerformanceIndices();
    }
    toast('Payment failed: ' + (err.message || 'Transaction rolled back safely without partial writes.'), 'error');
  } finally {
    isPaymentProcessing = false;
    if (payBtn) {
      payBtn.disabled = false;
      payBtn.textContent = '✓ Confirm Payment';
    }
  }
}

// ============================================================
// FINAL FEE COLLECTION UI & WORKFLOW UPGRADE CONTROLLERS
// ============================================================

let curUnifiedPayStudentId = null;
let curUnifiedPayState = null;

// 1. ALL STUDENTS OVERVIEW POPUP
function openAllStudentsModal() {
  const searchInp = document.getElementById('asm_search');
  if (searchInp) searchInp.value = '';
  const statusFilter = document.getElementById('asm_status_filter');
  if (statusFilter) statusFilter.value = 'all';
  renderAllStudentsModalTable();
  openM('allStudentsM');
}

function renderAllStudentsModalTable() {
  const bodyEl = document.getElementById('allStudentsBody');
  const countEl = document.getElementById('asm_count_badge');
  if (!bodyEl) return;

  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(curSess);
  const q = (document.getElementById('asm_search')?.value || '').toLowerCase().trim();
  const filter = document.getElementById('asm_status_filter')?.value || 'all';

  const eligibleStudents = (DB.students || []).filter(s =>
    s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni'
  );

  let filtered = eligibleStudents.filter(s => {
    if (!q) return true;
    const nameMatch = (s.name || '').toLowerCase().includes(q);
    const admMatch = String(s.admno || '').toLowerCase().includes(q);
    const fatherMatch = (s.father || '').toLowerCase().includes(q);
    const clsMatch = (s.cls || '').toLowerCase().includes(q);
    return nameMatch || admMatch || fatherMatch || clsMatch;
  });

  // Calculate fee status for each student
  const studentRows = filtered.map(s => {
    const sSess = s.session || curSess;
    const [sStartY, sEndY] = parseSessionYears(sSess);
    const curDue = calcStudentCurrentSessionDue(s, sSess);
    const arrears = calcStudentPreviousArrears(s, sSess);
    const totalDue = curDue + arrears;
    const paid = calcStudentSessionPaid(s, sSess);
    const totalApplicable = paid + totalDue;

    // School Fee Status & Period computation
    const activeDueMonths = [];
    MONTHS_LIST.forEach((mo, idx) => {
      const yr = (idx < 9) ? sStartY : sEndY;
      if (isFeeRecordCurrentlyDue(mo, yr, sSess) && isPeriodValidForStudent(s, mo, yr)) {
        let isPaid = false;
        let isPartial = false;
        let remAmt = 0;
        const fees = (DB.fees[`${s.id}_${mo}_${yr}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
        if (fees.length > 0) {
          const sf = fees[0];
          if (sf.paid) {
            isPaid = true;
          } else {
            const amt = Number(sf.amount) || 0;
            const pPaid = Number(sf.partialPaid) || 0;
            remAmt = (sf.partialRemaining !== undefined && sf.partialRemaining !== null) ? Number(sf.partialRemaining) : (amt - pPaid);
            if (pPaid > 0 && remAmt > 0) isPartial = true;
          }
        } else {
          const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { tuition: 400 };
          const cfg = getStudentFeeConfig(s.id);
          const baseAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
            ? Number(cfg.customTuition) : struct.tuition;
          let paidAmt = 0;
          if (Array.isArray(DB.payments)) {
            DB.payments.forEach(p => {
              if (!p.reversed && String(p.studentId) === String(s.id)) {
                if (Array.isArray(p.items)) {
                  p.items.forEach(it => {
                    if (it.month === mo && Number(it.year) === Number(yr) && (it.type === 'School Fee' || it.type === 'Tuition')) {
                      paidAmt += (Number(it.baseAmount || it.amount) || 0);
                    }
                  });
                }
              }
            });
          }
          if (paidAmt >= baseAmt) {
            isPaid = true;
          } else if (paidAmt > 0) {
            isPartial = true;
            remAmt = baseAmt - paidAmt;
          } else {
            remAmt = baseAmt;
          }
        }

        activeDueMonths.push({ mo, yr, idx, isPaid, isPartial, remAmt });
      }
    });

    const paidList = activeDueMonths.filter(m => m.isPaid);
    const partialList = activeDueMonths.filter(m => m.isPartial);
    const unpaidList = activeDueMonths.filter(m => !m.isPaid && !m.isPartial);

    let schoolPeriodHtml = '<span class="chip cb" style="font-size:10px">Upcoming</span>';
    if (activeDueMonths.length > 0) {
      if (paidList.length === activeDueMonths.length) {
        const firstMo = activeDueMonths[0].mo.slice(0, 3);
        const lastMo = activeDueMonths[activeDueMonths.length - 1].mo.slice(0, 3);
        const yrStr = activeDueMonths[0].yr === activeDueMonths[activeDueMonths.length - 1].yr
          ? activeDueMonths[0].yr
          : `${activeDueMonths[0].yr}–${activeDueMonths[activeDueMonths.length - 1].yr}`;
        const pText = (activeDueMonths.length === 1) ? `${firstMo} ${yrStr}` : `${firstMo}–${lastMo} ${yrStr}`;
        schoolPeriodHtml = `<span class="chip cg" style="font-size:10px;white-space:nowrap;font-weight:600">Paid · ${pText}</span>`;
      } else if (partialList.length > 0) {
        const dueOrPartial = activeDueMonths.filter(m => !m.isPaid);
        const firstMo = dueOrPartial[0].mo.slice(0, 3);
        const lastMo = dueOrPartial[dueOrPartial.length - 1].mo.slice(0, 3);
        const yrStr = dueOrPartial[0].yr === dueOrPartial[dueOrPartial.length - 1].yr
          ? dueOrPartial[0].yr
          : `${dueOrPartial[0].yr}–${dueOrPartial[dueOrPartial.length - 1].yr}`;
        const pText = (dueOrPartial.length === 1) ? `${firstMo} ${yrStr}` : `${firstMo}–${lastMo} ${yrStr}`;
        schoolPeriodHtml = `<span class="chip cy" style="font-size:10px;white-space:nowrap;font-weight:600">Partial · ${pText}</span>`;
      } else if (paidList.length === 0) {
        const firstMo = activeDueMonths[0].mo.slice(0, 3);
        const lastMo = activeDueMonths[activeDueMonths.length - 1].mo.slice(0, 3);
        const yrStr = activeDueMonths[0].yr === activeDueMonths[activeDueMonths.length - 1].yr
          ? activeDueMonths[0].yr
          : `${activeDueMonths[0].yr}–${activeDueMonths[activeDueMonths.length - 1].yr}`;
        const pText = (activeDueMonths.length === 1) ? `${firstMo} ${yrStr}` : `${firstMo}–${lastMo} ${yrStr} (${activeDueMonths.length} mos)`;
        schoolPeriodHtml = `<span class="chip cr" style="font-size:10px;white-space:nowrap;font-weight:600">Due · ${pText}</span>`;
      } else {
        const firstUnpaid = unpaidList[0].mo.slice(0, 3);
        const lastUnpaid = unpaidList[unpaidList.length - 1].mo.slice(0, 3);
        const unpYr = unpaidList[0].yr === unpaidList[unpaidList.length - 1].yr
          ? unpaidList[0].yr
          : `${unpaidList[0].yr}–${unpaidList[unpaidList.length - 1].yr}`;
        const unpPeriodStr = (unpaidList.length === 1) ? `${firstUnpaid} ${unpYr}` : `${firstUnpaid}–${lastUnpaid} ${unpYr}`;
        const firstPaid = paidList[0].mo.slice(0, 3);
        const lastPaid = paidList[paidList.length - 1].mo.slice(0, 3);
        const paidPeriodStr = (paidList.length === 1) ? `${firstPaid}` : `${firstPaid}–${lastPaid}`;
        schoolPeriodHtml = `<div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">
          <span class="chip cr" style="font-size:10px;white-space:nowrap;font-weight:600">Due · ${unpPeriodStr}</span>
          <span style="font-size:9.5px;color:var(--txt2);white-space:nowrap">(Paid ${paidPeriodStr})</span>
        </div>`;
      }
    }

    // Exam Fee Status (Sep, Dec, Mar)
    const examSepPaid = isExamFeeAlreadyPaid(s.id, 'September', sStartY);
    const examDecPaid = isExamFeeAlreadyPaid(s.id, 'December', sStartY);
    const examMarPaid = isExamFeeAlreadyPaid(s.id, 'March', sEndY);
    const examBadges = `
      <span class="chip ${examSepPaid ? 'cg' : 'cr'}" style="font-size:9.5px;padding:2px 5px" title="September Exam: ${examSepPaid ? 'Paid' : 'Due'}">Sep: ${examSepPaid ? '✓' : 'Due'}</span>
      <span class="chip ${examDecPaid ? 'cg' : 'cb'}" style="font-size:9.5px;padding:2px 5px;${examDecPaid ? '' : 'opacity:0.85'}" title="December Exam: ${examDecPaid ? 'Paid' : 'Upcoming'}">Dec: ${examDecPaid ? '✓' : 'Upc'}</span>
      <span class="chip ${examMarPaid ? 'cg' : 'cb'}" style="font-size:9.5px;padding:2px 5px;${examMarPaid ? '' : 'opacity:0.85'}" title="March Exam: ${examMarPaid ? 'Paid' : 'Upcoming'}">Mar: ${examMarPaid ? '✓' : 'Upc'}</span>
    `;

    // Admission Fee Status
    const admStat = getStudentAdmissionFeeStatus(s.id, sSess);
    const admBadge = admStat.status === 'N/A'
      ? '<span style="font-size:10px;color:var(--txt2)">N/A</span>'
      : (admStat.isPaid
        ? '<span class="chip cg" style="font-size:9.5px;padding:2px 6px">Paid ✓</span>'
        : (admStat.isPartial
          ? `<span class="chip cy" style="font-size:9.5px;padding:2px 6px">${admStat.label}</span>`
          : (admStat.isUpcoming
            ? '<span class="chip cb" style="font-size:9.5px;padding:2px 6px">Upcoming</span>'
            : '<span class="chip cr" style="font-size:9.5px;padding:2px 6px">Due</span>')));

    return {
      student: s,
      curDue,
      arrears,
      totalDue,
      paid,
      totalApplicable,
      schoolPeriodHtml,
      examBadges,
      admBadge
    };
  });

  // Apply status filter
  let displayRows = studentRows;
  if (filter === 'due') {
    displayRows = studentRows.filter(r => r.totalDue > 0);
  } else if (filter === 'paid') {
    displayRows = studentRows.filter(r => r.totalDue === 0 && r.paid > 0);
  } else if (filter === 'partial') {
    displayRows = studentRows.filter(r => r.paid > 0 && r.totalDue > 0);
  }

  if (countEl) countEl.textContent = `Showing ${displayRows.length} of ${eligibleStudents.length} students`;

  if (displayRows.length === 0) {
    bodyEl.innerHTML = '<div style="text-align:center;padding:30px;color:var(--txt2);font-size:13px">No students match the current search & filter criteria.</div>';
    return;
  }

  // Group by Class
  const byClass = {};
  displayRows.forEach(r => {
    const c = r.student.cls || 'Other';
    if (!byClass[c]) byClass[c] = [];
    byClass[c].push(r);
  });

  let html = '';
  CLASSES.concat(['Other']).forEach(cls => {
    const list = byClass[cls];
    if (!list || list.length === 0) return;

    html += `
      <div style="margin-bottom:14px;border:1px solid var(--bdr);border-radius:8px;overflow:hidden;background:#fff">
        <div style="background:var(--bg);padding:7px 12px;border-bottom:1px solid var(--bdr);display:flex;justify-content:space-between;align-items:center">
          <strong style="font-size:12.5px;color:var(--txt)">${clL(cls)}</strong>
          <span style="font-size:11px;color:var(--txt2)">${list.length} Student${list.length > 1 ? 's' : ''}</span>
        </div>
        <div class="tw" style="overflow-x:auto">
          <table style="width:100%;font-size:11.5px;margin:0;border-collapse:collapse;min-width:1040px">
            <thead>
              <tr style="background:var(--bg)">
                <th style="padding:6px 8px;white-space:nowrap;width:55px">Adm #</th>
                <th style="padding:6px 8px;min-width:130px">Student Name</th>
                <th style="padding:6px 8px;white-space:nowrap;width:75px">Class/Sec</th>
                <th style="padding:6px 8px;white-space:nowrap;text-align:right;width:75px">Total Fee</th>
                <th style="padding:6px 8px;white-space:nowrap;text-align:right;width:70px">Paid</th>
                <th style="padding:6px 8px;white-space:nowrap;text-align:right;width:80px">Current Due</th>
                <th style="padding:6px 8px;white-space:nowrap;text-align:right;width:65px">Arrears</th>
                <th style="padding:6px 8px;min-width:160px">School Fee Status & Period</th>
                <th style="padding:6px 8px;white-space:nowrap;min-width:130px">Exam Fees</th>
                <th style="padding:6px 8px;white-space:nowrap;width:70px">Admission</th>
                <th style="padding:6px 8px;white-space:nowrap;text-align:center;width:80px">Action</th>
              </tr>
            </thead>
            <tbody>
              ${list.map(r => `
                <tr>
                  <td style="padding:6px 8px"><strong>${r.student.admno}</strong></td>
                  <td style="padding:6px 8px">
                    <div style="font-weight:600">${r.student.name}</div>
                    ${r.student.father ? `<div style="font-size:9.5px;color:var(--txt2);line-height:1.2">F: ${r.student.father}</div>` : ''}
                  </td>
                  <td style="padding:6px 8px">
                    <span class="chip cb2" style="font-size:10px;padding:2px 5px">${clL(r.student.cls)}${r.student.section ? ' (' + r.student.section + ')' : ''}</span>
                    <div style="font-size:9.5px;color:var(--txt2);margin-top:2px">Session: <strong>${r.student.session || curSess}</strong></div>
                  </td>
                  <td style="padding:6px 8px;text-align:right;white-space:nowrap;font-weight:600">₹${r.totalApplicable.toLocaleString('en-IN')}</td>
                  <td style="padding:6px 8px;text-align:right;white-space:nowrap;color:var(--grn);font-weight:600">₹${r.paid.toLocaleString('en-IN')}</td>
                  <td style="padding:6px 8px;text-align:right;white-space:nowrap;color:${r.curDue > 0 ? 'var(--red)' : 'var(--txt2)'};font-weight:${r.curDue > 0 ? '700' : 'normal'}">₹${r.curDue.toLocaleString('en-IN')}</td>
                  <td style="padding:6px 8px;text-align:right;white-space:nowrap;color:${r.arrears > 0 ? 'var(--red)' : 'var(--txt2)'};font-weight:${r.arrears > 0 ? '700' : 'normal'}">${r.arrears > 0 ? '₹' + r.arrears.toLocaleString('en-IN') : '₹0'}</td>
                  <td style="padding:6px 8px">${r.schoolPeriodHtml}</td>
                  <td style="padding:6px 8px"><div style="display:flex;gap:3px;align-items:center">${r.examBadges}</div></td>
                  <td style="padding:6px 8px">${r.admBadge}</td>
                  <td style="padding:6px 8px;text-align:center">
                    <button class="btn bo bsm" onclick="viewStudentFromAllModal(${r.student.id})" style="font-size:10px;padding:3px 7px;white-space:nowrap">View Details</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  });

  bodyEl.innerHTML = html;
}

function viewStudentFromAllModal(sid) {
  closeM('allStudentsM');
  selectStudentForPayment(sid);
  openStudentFeeDetailsModal(sid);
}

function viewSt(sid) {
  openStudentFeeDetailsModal(sid);
}

// 2. STUDENT FEE DETAILS POPUP
function openStudentFeeDetailsModal(sid, targetSession = null) {
  const targetId = sid || curFSid;
  if (!targetId || targetId === 'all') {
    toast('Please select a student first', 'warning');
    return;
  }
  const s = (DB.students || []).find(x => x.id === targetId);
  if (!s) {
    toast('Student record not found', 'error');
    return;
  }

  curUnifiedPayStudentId = s.id;
  const bodyEl = document.getElementById('feeDetailsBody');
  if (!bodyEl) return;

  const enrollments = getStudentEnrollments(s);
  const curSess = targetSession || s.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const currentEnr = enrollments.find(e => e.session === curSess) || { session: curSess, cls: s.cls, section: s.section || 'A' };
  const effectiveClass = currentEnr.cls || s.cls;
  const [startY, endY] = parseSessionYears(curSess);
  const struct = (DB.feeStructures && DB.feeStructures[effectiveClass]) ? DB.feeStructures[effectiveClass] : { tuition: 400, admission: 500, examFee: 200 };
  const cfg = getStudentFeeConfig(s.id);

  const curDue = calcStudentCurrentSessionDue(s, curSess);
  const arrears = calcStudentPreviousArrears(s, curSess);
  const paidTot = calcStudentSessionPaid(s, curSess);
  const totalApplicable = paidTot + curDue + arrears;

  // Build Monthly School Fee Ledger
  const monthlyRows = MONTHS_LIST.map((mo, idx) => {
    const yr = (idx < 9) ? startY : endY;
    const key = `${s.id}_${mo}_${yr}`;
    const allFees = (DB.fees[key] || []).filter(f => f.enabled !== false && f.type !== 'Van Fee' && f.type !== 'Transport Fee');
    const schFee = allFees.find(f => f.type === 'School Fee' || f.type === 'Tuition Fee');

    let amt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
      ? Number(cfg.customTuition) : struct.tuition;
    let statusText = 'Pending';
    let statusColor = 'var(--red)';
    let receiptStr = '–';

    if (schFee) {
      if (schFee.paid || (schFee.partialPaid && schFee.partialPaid > 0)) {
        amt = Number(schFee.amount) || amt;
      } else {
        // Synchronize unpaid fee amount with student's configured rate
        schFee.amount = amt;
      }
      if (schFee.receiptNo) receiptStr = schFee.receiptNo;
    }

    const periodStatus = getFeePeriodStatus(schFee, mo, yr, curSess);
    statusText = periodStatus.label;
    if (periodStatus.status === 'Paid') statusColor = 'var(--grn)';
    else if (periodStatus.status === 'Partial') statusColor = 'var(--ylw)';
    else if (periodStatus.status === 'Upcoming') statusColor = 'var(--txt2)';
    else statusColor = 'var(--red)';

    return `
      <tr>
        <td><strong>${mo} ${yr}</strong></td>
        <td>School Fee</td>
        <td>₹${amt.toLocaleString('en-IN')}</td>
        <td style="color:${statusColor};font-weight:600">${statusText}</td>
        <td>${receiptStr}</td>
      </tr>
    `;
  }).join('');

  // Exam Fees
  const examRows = [
    { mo: 'September', yr: startY, label: 'Half-Yearly Exam' },
    { mo: 'December', yr: startY, label: 'Quarterly / Pre-Board Exam' },
    { mo: 'March', yr: endY, label: 'Annual Board Exam' }
  ].map(ex => {
    const isPaid = isExamFeeAlreadyPaid(s.id, ex.mo, ex.yr);
    let examReceipt = '–';
    const key = `${s.id}_${ex.mo}_${ex.yr}`;
    const fees = DB.fees && DB.fees[key];
    if (Array.isArray(fees)) {
      const ef = fees.find(f => f.type === 'Exam Fee');
      if (ef && ef.receiptNo) examReceipt = ef.receiptNo;
    }
    if (examReceipt === '–' && Array.isArray(DB.payments)) {
      const p = DB.payments.find(p =>
        !p.reversed &&
        String(p.studentId) === String(s.id) &&
        Array.isArray(p.items) &&
        p.items.some(it => it.type === 'Exam Fee' && it.month === ex.mo && Number(it.year) === Number(ex.yr))
      );
      if (p && p.receiptNo) examReceipt = p.receiptNo;
    }
    const amt = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
      ? Number(cfg.examFee) : (struct.examFee || 200);
    const exStatus = isPaid
      ? { label: 'Paid ✓', color: 'var(--grn)' }
      : (() => {
          const ps = getFeePeriodStatus(null, ex.mo, ex.yr, curSess);
          return { label: ps.label, color: ps.isUpcoming ? 'var(--txt2)' : 'var(--red)' };
        })();
    return `
      <tr>
        <td><strong>${ex.mo} ${ex.yr}</strong></td>
        <td>Exam Fee (${ex.label})</td>
        <td>₹${amt.toLocaleString('en-IN')}</td>
        <td style="color:${exStatus.color};font-weight:600">${exStatus.label}</td>
        <td>${examReceipt}</td>
      </tr>
    `;
  }).join('');

  // Admission Fee
  const admStat = getStudentAdmissionFeeStatus(s.id, curSess);
  const admAmt = (cfg.customAdmission !== null && cfg.customAdmission !== undefined && cfg.customAdmission !== '' && !isNaN(Number(cfg.customAdmission)))
    ? Number(cfg.customAdmission) : (struct.admission || 500);
  const admRow = `
    <tr>
      <td><strong>Session ${curSess}</strong></td>
      <td>Admission Fee (One-Time)</td>
      <td>₹${admAmt.toLocaleString('en-IN')}</td>
      <td style="color:${admStat.color};font-weight:600">${admStat.label}</td>
      <td>${admStat.receiptNo || '–'}</td>
    </tr>
  `;

  // Arrears Breakdown
  const arrearsItems = getStudentPreviousArrearsBreakdown(s, curSess);
  let arrearsHtml = '';
  if (arrearsItems.length > 0) {
    const totalArrearsAmt = arrearsItems.reduce((acc, it) => acc + (Number(it.remainingAmount) || 0), 0);
    arrearsHtml = `
      <div style="margin-top:14px">
        <h4 style="font-size:12.5px;margin-bottom:6px;color:#c2410c">⚠️ Previous Session Arrears Breakdown</h4>
        <div class="tw">
          <table style="font-size:11.5px">
            <thead>
              <tr>
                <th style="padding:6px 10px;text-align:left;width:15%">Session</th>
                <th style="padding:6px 10px;text-align:left;width:35%">Fee Category</th>
                <th style="padding:6px 10px;text-align:left;width:30%">Period / Month</th>
                <th style="padding:6px 10px;text-align:right;width:20%">Remaining Due</th>
              </tr>
            </thead>
            <tbody>
              ${arrearsItems.map(it => {
                const isUnallocated = (it.source === 'config' || it.isUnallocated || (it.category && it.category.includes('Unallocated')) || it.category === 'Previous Session Arrears' || it.category === 'Previous Arrears');
                const sessionDisplay = it.session ? `${it.session}` : '–';
                
                let categoryDisplay = '';
                let periodDisplay = '';
                
                if (isUnallocated) {
                  categoryDisplay = `<span style="font-weight:600;color:#c2410c">Unallocated Previous Session Arrears</span>`;
                  periodDisplay = `<span style="color:var(--txt2);font-style:italic">Historical period unavailable</span>`;
                } else {
                  const rawCat = (it.category === 'Tuition Fee') ? 'School Fee' : (it.category || 'Fee');
                  categoryDisplay = `<strong>${escapeHtml(rawCat)}</strong>`;
                  
                  if (rawCat === 'Admission Fee') {
                    periodDisplay = (it.period && it.period !== 'Historical period unavailable' && !it.period.startsWith('Session'))
                      ? escapeHtml(it.period)
                      : `Session ${it.session}`;
                  } else if (it.period && it.period !== 'Historical period unavailable') {
                    periodDisplay = escapeHtml(it.period);
                  } else {
                    periodDisplay = `<span style="color:var(--txt2);font-style:italic">–</span>`;
                  }
                }
                
                return `
                  <tr>
                    <td style="padding:6px 10px;white-space:nowrap">${sessionDisplay}</td>
                    <td style="padding:6px 10px">${categoryDisplay}</td>
                    <td style="padding:6px 10px">${periodDisplay}</td>
                    <td style="padding:6px 10px;text-align:right;color:var(--red);font-weight:700;white-space:nowrap">₹${Number(it.remainingAmount).toLocaleString('en-IN')}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr style="background:var(--bg);font-weight:700">
                <td colspan="3" style="padding:6px 10px;text-align:right;color:#c2410c">Total Previous Session Arrears:</td>
                <td style="padding:6px 10px;text-align:right;color:var(--red);font-size:12.5px;white-space:nowrap">₹${totalArrearsAmt.toLocaleString('en-IN')}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;
  }

  // Enrollment selector control
  let enrollmentControlHtml = '';
  if (enrollments.length > 1) {
    enrollmentControlHtml = `
      <div style="display:flex;align-items:center;gap:6px">
        <span style="font-size:11.5px;color:var(--txt2);font-weight:600">Selected Enrollment:</span>
        <select id="feeDetailsSessSelect" onchange="openStudentFeeDetailsModal(${s.id}, this.value)" style="padding:4px 8px;font-size:12px;border:1.5px solid var(--pri);border-radius:6px;font-weight:600;background:#fff;color:var(--pri);cursor:pointer">
          ${enrollments.map(e => `
            <option value="${e.session}" ${e.session === curSess ? 'selected' : ''}>
              Class ${clL(e.cls)} — Session ${e.session}${e.session === s.session ? ' (Current)' : ' (Historical)'}
            </option>
          `).join('')}
        </select>
      </div>
    `;
  } else {
    enrollmentControlHtml = `<span class="chip cb2" style="font-size:11.5px;font-weight:600">Enrollment: Class ${clL(effectiveClass)} — Session ${curSess}</span>`;
  }

  bodyEl.innerHTML = `
    <!-- Student Header -->
    <div style="background:var(--bg);border-radius:8px;padding:12px 14px;margin-bottom:12px;border:1px solid var(--bdr)">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <div style="display:flex;align-items:center;gap:12px">
          <div id="feeModalAvatarWrap" style="width:46px;height:46px;border-radius:50%;border:1.5px solid var(--bdr);background:var(--card);overflow:hidden;display:flex;align-items:center;justify-content:center;flex-shrink:0">
            <span id="feeModalAvatarInitials" style="font-size:14px;font-weight:700;color:var(--txt2)">${(s.name || '?').split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase()}</span>
            <img id="feeModalAvatarImg" src="" alt="${s.name}" style="display:none;width:100%;height:100%;object-fit:cover">
          </div>
          <div>
            <div style="font-size:16px;font-weight:700">${s.name}</div>
            <div style="font-size:12px;color:var(--txt2);margin-top:2px">
              Adm No: <strong>${s.admno}</strong>${s.srNo ? ` | SR No: <strong>${s.srNo}</strong>` : ''} | Class ${clL(effectiveClass)} (Sec ${currentEnr.section || s.section || 'A'}) | Father: ${s.father || '–'} | Phone: ${s.phone || '–'}
            </div>
          </div>
        </div>
        ${enrollmentControlHtml}
      </div>
    </div>

    <!-- 4 Summary Stat Cards -->
    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:14px">
      <div style="background:#f8f9fa;border:1px solid var(--bdr);border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:11px;color:var(--txt2)">Total Applicable</div>
        <div style="font-size:16px;font-weight:700;color:var(--txt);margin-top:2px">₹${totalApplicable.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:#eafaf1;border:1px solid #a9dfbf;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:11px;color:var(--grn)">Total Paid</div>
        <div style="font-size:16px;font-weight:700;color:var(--grn);margin-top:2px">₹${paidTot.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:#fdf2f2;border:1px solid #f5b7b1;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:11px;color:var(--red)">Current Session Due</div>
        <div style="font-size:16px;font-weight:700;color:var(--red);margin-top:2px">₹${curDue.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:11px;color:#c2410c">Previous Arrears</div>
        <div style="font-size:16px;font-weight:700;color:#c2410c;margin-top:2px">₹${arrears.toLocaleString('en-IN')}</div>
      </div>
    </div>

    <!-- 12-Month School Fee Breakdown -->
    <div>
      <h4 style="font-size:12.5px;margin-bottom:6px">📅 Enrollment: Class ${clL(effectiveClass)} — Academic Session ${curSess} Monthly School Fee</h4>
      <div class="tw">
        <table style="font-size:11.5px">
          <thead><tr><th>Period</th><th>Category</th><th>Amount</th><th>Status</th><th>Receipt #</th></tr></thead>
          <tbody>${monthlyRows}</tbody>
        </table>
      </div>
    </div>

    <!-- Exam & Admission Fees -->
    <div style="margin-top:14px">
      <h4 style="font-size:12.5px;margin-bottom:6px">📝 Exam & One-Time Admission Fees</h4>
      <div class="tw">
        <table style="font-size:11.5px">
          <thead><tr><th>Period</th><th>Category</th><th>Amount</th><th>Status</th><th>Receipt #</th></tr></thead>
          <tbody>${examRows}${admRow}</tbody>
        </table>
      </div>
    </div>

    ${arrearsHtml}
  `;

  if (s.photo) {
    resolveStudentPhotoUrl(s.photo).then(uri => {
      const img = document.getElementById('feeModalAvatarImg');
      const init = document.getElementById('feeModalAvatarInitials');
      if (uri && img) {
        img.src = uri;
        img.style.display = 'block';
        if (init) init.style.display = 'none';
      }
    });
  }

  openM('feeDetailsM');
}

const openFeeDetails = openStudentFeeDetailsModal;

function openUnifiedCollectFromDetails() {
  closeM('feeDetailsM');
  openUnifiedCollectFeeModal(curUnifiedPayStudentId);
}

// 3. UNIFIED ONE-WORKFLOW PAYMENT COLLECTION MODAL
function openUnifiedCollectFeeModal(sid) {
  const targetId = sid || curFSid;
  if (!targetId || targetId === 'all') {
    toast('Please select a student from the dropdown first', 'warning');
    return;
  }
  const s = (DB.students || []).find(x => x.id === targetId);
  if (!s) {
    toast('Student not found', 'error');
    return;
  }

  curUnifiedPayStudentId = s.id;
  const curSess = s.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(curSess);
  const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { tuition: 400, admission: 500, examFee: 200 };
  const cfg = getStudentFeeConfig(s.id);

  const schoolRate = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
    ? Number(cfg.customTuition) : struct.tuition;
  const examRate = cfg.examFee || struct.examFee || 200;
  const admRate = cfg.customAdmission || struct.admission || 500;
  const arrearsAmt = calcStudentPreviousArrears(s, curSess);

  // Initialize payment state
  curUnifiedPayState = {
    studentId: s.id,
    session: curSess,
    categories: {
      school: true,
      exam: false,
      admission: false,
      arrears: false
    },
    rates: {
      school: schoolRate,
      exam: examRate,
      admission: admRate
    },
    selectedMonths: {}, // key: "Month_Year" => true
    selectedExams: {
      September: false,
      December: false,
      March: false
    },
    selectedAdmission: false,
    selectedArrears: false,
    arrearsAmount: arrearsAmt,
    lateFee: 0,
    discountAmt: 0,
    discountReason: '',
    paymentDate: new Date().toISOString().split('T')[0],
    paymentMode: 'Cash',
    amountReceived: 0,
    manualAmtReceived: false
  };

  // Pre-select current month if unpaid, or first pending month
  const activeMo = document.getElementById('fe_mo')?.value || 'April';
  const activeYr = parseInt(document.getElementById('fe_yr')?.value) || startY;
  const activeKey = `${activeMo}_${activeYr}`;

  // Check if active month school fee is unpaid
  const activeFees = (DB.fees[`${s.id}_${activeKey}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
  const isActivePaid = activeFees.length > 0 && activeFees.every(f => f.paid);
  if (!isActivePaid && isPeriodValidForStudent(s, activeMo, activeYr)) {
    curUnifiedPayState.selectedMonths[activeKey] = true;
  } else {
    // Select first pending month
    for (let i = 0; i < MONTHS_LIST.length; i++) {
      const mo = MONTHS_LIST[i];
      const yr = (i < 9) ? startY : endY;
      const k = `${mo}_${yr}`;
      if (isFeeRecordCurrentlyDue(mo, yr, curSess) && isPeriodValidForStudent(s, mo, yr)) {
        const fees = (DB.fees[`${s.id}_${k}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
        if (!fees.length || !fees.every(f => f.paid)) {
          curUnifiedPayState.selectedMonths[k] = true;
          break;
        }
      }
    }
  }

  renderUnifiedCollectModalUI();
  openM('unifiedCollectM');
}

function renderUnifiedCollectModalUI() {
  const bodyEl = document.getElementById('unifiedCollectBody');
  if (!bodyEl || !curUnifiedPayState) return;

  const s = (DB.students || []).find(x => x.id === curUnifiedPayState.studentId);
  if (!s) return;

  const curSess = curUnifiedPayState.session;
  const [startY, endY] = parseSessionYears(curSess);
  const titleEl = document.getElementById('ucm_title');
  if (titleEl) titleEl.textContent = `💳 Collect Fee — ${s.name} (Adm: ${s.admno})`;

  // 1. Month Cards Grid (April to March)
  const monthCardsHtml = MONTHS_LIST.map((mo, idx) => {
    const yr = (idx < 9) ? startY : endY;
    const key = `${mo}_${yr}`;
    const feeArr = (DB.fees[`${s.id}_${key}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
    const schFee = feeArr.length > 0 ? feeArr[0] : null;
    const isPaid = feeArr.length > 0 && feeArr.every(f => f.paid);
    const isPartial = feeArr.length > 0 && feeArr.some(f => f.partialRemaining > 0);
    const remAmt = isPartial ? feeArr[0].partialRemaining : curUnifiedPayState.rates.school;
    const isChecked = !!curUnifiedPayState.selectedMonths[key] && !isPaid;

    const periodStatus = getFeePeriodStatus(schFee, mo, yr, curSess);
    const statusBadge = `<span class="chip ${periodStatus.chipClass}" style="font-size:9.5px">${periodStatus.label}</span>`;

    return `
      <div style="border:1.5px solid ${isChecked ? 'var(--red)' : 'var(--bdr)'};border-radius:6px;padding:8px 10px;background:${isPaid ? '#f8f9fa' : (isChecked ? '#fff5f5' : '#fff')};opacity:${isPaid ? '0.65' : '1'}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;cursor:${isPaid ? 'default' : 'pointer'};margin:0">
            <input type="checkbox" ${isPaid ? 'disabled' : ''} ${isChecked ? 'checked' : ''} onchange="toggleUnifiedMonth('${key}', this.checked)" style="cursor:pointer">
            ${mo.substring(0, 3)} ${yr}
          </label>
          ${statusBadge}
        </div>
        <div style="font-size:11px;color:var(--txt2);display:flex;justify-content:space-between">
          <span>Fee:</span>
          <strong>₹${isPaid ? curUnifiedPayState.rates.school : remAmt}</strong>
        </div>
      </div>
    `;
  }).join('');

  // 2. Exam Cards (Sep, Dec, Mar)
  const examCards = [
    { mo: 'September', yr: startY, label: 'Half-Yearly' },
    { mo: 'December', yr: startY, label: 'Pre-Board / Qtr' },
    { mo: 'March', yr: endY, label: 'Annual Final' }
  ].map(ex => {
    const isPaid = isExamFeeAlreadyPaid(s.id, ex.mo, ex.yr);
    const isChecked = !!curUnifiedPayState.selectedExams[ex.mo] && !isPaid;
    const exPeriodStatus = isPaid
      ? { label: 'Paid ✓', chipClass: 'cg' }
      : getFeePeriodStatus(null, ex.mo, ex.yr, curSess);
    return `
      <div style="border:1.5px solid ${isChecked ? 'var(--red)' : 'var(--bdr)'};border-radius:6px;padding:8px 10px;background:${isPaid ? '#f8f9fa' : (isChecked ? '#fff5f5' : '#fff')};opacity:${isPaid ? '0.65' : '1'}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;cursor:${isPaid ? 'default' : 'pointer'};margin:0">
            <input type="checkbox" ${isPaid ? 'disabled' : ''} ${isChecked ? 'checked' : ''} onchange="toggleUnifiedExam('${ex.mo}', this.checked)">
            ${ex.mo} (${ex.label})
          </label>
          <span class="chip ${exPeriodStatus.chipClass}" style="font-size:9.5px">${exPeriodStatus.label}</span>
        </div>
        <div style="font-size:11px;color:var(--txt2);display:flex;justify-content:space-between">
          <span>Rate:</span>
          <strong>₹${curUnifiedPayState.rates.exam}</strong>
        </div>
      </div>
    `;
  }).join('');

  // 3. Admission Fee Card
  const admStat = getStudentAdmissionFeeStatus(s.id, curSess);
  const admPaid = admStat.isPaid;
  const admChecked = !!curUnifiedPayState.selectedAdmission && !admPaid;

  // 4. Arrears Option
  const arrearsAmt = curUnifiedPayState.arrearsAmount;
  const arrearsChecked = !!curUnifiedPayState.selectedArrears && arrearsAmt > 0;

  bodyEl.innerHTML = `
    <!-- Section A: Student Information -->
    <div style="background:var(--bg);border-radius:8px;padding:10px 14px;margin-bottom:12px;border:1px solid var(--bdr);display:flex;justify-content:space-between;align-items:center">
      <div>
        <strong style="font-size:14px">${s.name}</strong>
        <span style="font-size:12px;color:var(--txt2);margin-left:8px">Adm No: <strong>${s.admno}</strong> | ${clL(s.cls)} (Sec ${s.section || 'A'}) | Father: ${s.father || '–'}</span>
      </div>
      <span class="chip cb2" style="font-size:11px">Session: ${curSess}</span>
    </div>

    <!-- Section B: Fee Category Toggles & Editable Rates -->
    <div style="background:#fff;border:1px solid var(--bdr);border-radius:8px;padding:12px;margin-bottom:12px">
      <div style="font-size:11.5px;font-weight:700;color:var(--txt2);text-transform:uppercase;margin-bottom:8px">Fee Categories & Current Payment Rates</div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">
        <div style="background:var(--bg);padding:8px 10px;border-radius:6px">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;margin-bottom:4px">
            <input type="checkbox" ${curUnifiedPayState.categories.school ? 'checked' : ''} onchange="toggleUnifiedCategory('school', this.checked)">
            School Fee (Monthly)
          </label>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="font-size:11px;color:var(--txt2)">₹</span>
            <input type="number" value="${curUnifiedPayState.rates.school}" min="0" onchange="updateUnifiedRate('school', this.value)" style="padding:3px 6px;font-size:12px;width:100px;font-weight:700">
          </div>
        </div>

        <div style="background:var(--bg);padding:8px 10px;border-radius:6px">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;margin-bottom:4px">
            <input type="checkbox" ${curUnifiedPayState.categories.exam ? 'checked' : ''} onchange="toggleUnifiedCategory('exam', this.checked)">
            Exam Fee
          </label>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="font-size:11px;color:var(--txt2)">₹</span>
            <input type="number" value="${curUnifiedPayState.rates.exam}" min="0" onchange="updateUnifiedRate('exam', this.value)" style="padding:3px 6px;font-size:12px;width:100px;font-weight:700">
          </div>
        </div>

        <div style="background:var(--bg);padding:8px 10px;border-radius:6px">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;margin-bottom:4px">
            <input type="checkbox" ${curUnifiedPayState.categories.admission ? 'checked' : ''} ${admPaid ? 'disabled' : ''} onchange="toggleUnifiedCategory('admission', this.checked)">
            Admission Fee (One-Time)
          </label>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="font-size:11px;color:var(--txt2)">₹</span>
            <input type="number" value="${curUnifiedPayState.rates.admission}" min="0" ${admPaid ? 'disabled' : ''} onchange="updateUnifiedRate('admission', this.value)" style="padding:3px 6px;font-size:12px;width:100px;font-weight:700">
          </div>
        </div>
      </div>
    </div>

    <!-- Section C: School Fee Month Selection Grid -->
    ${curUnifiedPayState.categories.school ? `
      <div style="background:#fff;border:1px solid var(--bdr);border-radius:8px;padding:12px;margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <strong style="font-size:12.5px">Select School Fee Months to Collect:</strong>
          <div style="display:flex;gap:6px">
            <button class="btn bo bsm" onclick="selectUnifiedAllMonths()" style="font-size:11px;padding:2px 8px">Select Full Year (12 Mos)</button>
            <button class="btn bo bsm" onclick="selectUnifiedPendingMonths()" style="font-size:11px;padding:2px 8px">Select All Pending</button>
            <button class="btn bo bsm" onclick="clearUnifiedMonths()" style="font-size:11px;padding:2px 8px">Clear Selection</button>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px">
          ${monthCardsHtml}
        </div>
      </div>
    ` : ''}

    <!-- Section D: Exam Fee Selection -->
    ${curUnifiedPayState.categories.exam ? `
      <div style="background:#fff;border:1px solid var(--bdr);border-radius:8px;padding:12px;margin-bottom:12px">
        <strong style="font-size:12.5px;display:block;margin-bottom:8px">Select Exam Fees to Collect:</strong>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px">
          ${examCards}
        </div>
      </div>
    ` : ''}

    <!-- Section E: Admission Fee & Previous Arrears -->
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px">
      ${curUnifiedPayState.categories.admission ? `
        <div style="border:1.5px solid ${admChecked ? 'var(--red)' : 'var(--bdr)'};border-radius:6px;padding:10px;background:${admPaid ? '#f8f9fa' : (admChecked ? '#fff5f5' : '#fff')}">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;margin:0">
              <input type="checkbox" ${admPaid ? 'disabled' : ''} ${admChecked ? 'checked' : ''} onchange="toggleUnifiedAdmission(this.checked)">
              Admission Fee (Session ${curSess})
            </label>
            ${admPaid
              ? '<span class="chip cg" style="font-size:9.5px">Paid ✓</span>'
              : (admStat.isPartial
                ? `<span class="chip cy" style="font-size:9.5px">${admStat.label}</span>`
                : (admStat.isUpcoming
                  ? '<span class="chip cb" style="font-size:9.5px">Upcoming</span>'
                  : '<span class="chip cr" style="font-size:9.5px">Unpaid</span>'))}
          </div>
          <div style="font-size:11.5px;color:var(--txt2);display:flex;justify-content:space-between">
            <span>Payable:</span>
            <strong>₹${admPaid ? 0 : (admStat.isPartial ? admStat.remainingAmount : curUnifiedPayState.rates.admission)}</strong>
          </div>
        </div>
      ` : '<div></div>'}

      ${arrearsAmt > 0 ? `
        <div style="border:1.5px solid ${arrearsChecked ? 'var(--red)' : 'var(--bdr)'};border-radius:6px;padding:10px;background:${arrearsChecked ? '#fff5f5' : '#fff'}">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;margin:0;color:#c2410c">
              <input type="checkbox" ${arrearsChecked ? 'checked' : ''} onchange="toggleUnifiedArrears(this.checked)">
              Previous Session Arrears
            </label>
            <span class="chip cr" style="font-size:9.5px">Arrears</span>
          </div>
          <div style="font-size:11.5px;color:var(--txt2);display:flex;justify-content:space-between">
            <span>Outstanding Due:</span>
            <strong style="color:var(--red)">₹${arrearsAmt.toLocaleString('en-IN')}</strong>
          </div>
        </div>
      ` : '<div></div>'}
    </div>

    <!-- Section F: Payment Form, Adjustments & Partial Payment -->
    <div style="background:var(--bg);border-radius:8px;padding:12px;border:1px solid var(--bdr)">
      <div class="g4" style="gap:10px;margin-bottom:10px">
        <div class="fg">
          <label style="font-size:11px">Payment Date</label>
          <input type="date" id="ucm_dt" value="${curUnifiedPayState.paymentDate}" onchange="curUnifiedPayState.paymentDate=this.value" style="padding:4px 8px;font-size:12px">
        </div>
        <div class="fg">
          <label style="font-size:11px">Payment Method</label>
          <select id="ucm_md" onchange="curUnifiedPayState.paymentMode=this.value" style="padding:4px 8px;font-size:12px">
            <option ${curUnifiedPayState.paymentMode==='Cash'?'selected':''}>Cash</option>
            <option ${curUnifiedPayState.paymentMode==='UPI'?'selected':''}>UPI</option>
            <option ${curUnifiedPayState.paymentMode==='Bank Transfer'?'selected':''}>Bank Transfer</option>
            <option ${curUnifiedPayState.paymentMode==='Cheque'?'selected':''}>Cheque</option>
            <option ${curUnifiedPayState.paymentMode==='Other'?'selected':''}>Other</option>
          </select>
        </div>
        <div class="fg">
          <label style="font-size:11px">Late Fee (₹)</label>
          <input type="number" id="ucm_late_fee" value="${curUnifiedPayState.lateFee}" min="0" oninput="calcUnifiedTotals()" style="padding:4px 8px;font-size:12px">
        </div>
        <div class="fg">
          <label style="font-size:11px">Discount (₹)</label>
          <input type="number" id="ucm_disc" value="${curUnifiedPayState.discountAmt}" min="0" oninput="calcUnifiedTotals()" style="padding:4px 8px;font-size:12px">
        </div>
      </div>

      <div class="fg" style="margin-bottom:10px">
        <label style="font-size:11px">Discount Reason <span style="color:var(--txt2);font-weight:normal">(Required if Discount &gt; 0)</span></label>
        <input type="text" id="ucm_disc_reason" list="ucm_disc_reasons" placeholder="e.g. Financial assistance, Sibling concession, Principal-approved concession..." value="${escapeHtml(curUnifiedPayState.discountReason || '')}" oninput="curUnifiedPayState.discountReason=this.value" onchange="curUnifiedPayState.discountReason=this.value" style="padding:4px 8px;font-size:12px;width:100%">
        <datalist id="ucm_disc_reasons">
          <option value="Financial assistance">
          <option value="Sibling concession">
          <option value="Principal-approved concession">
          <option value="Special concession">
          <option value="Staff ward concession">
          <option value="Other">
        </datalist>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid var(--bdr)">
        <div>
          <div style="font-size:11px;color:var(--txt2)">Subtotal: <span id="ucm_subtotal">₹0</span></div>
          <div style="font-size:13px;font-weight:700">Net Payable: <span id="ucm_net" style="color:var(--red);font-size:17px">₹0</span></div>
        </div>
        <div style="text-align:right">
          <label style="font-size:11px;font-weight:700;display:block">Amount Received (₹):</label>
          <input type="number" id="ucm_amt_received" value="${curUnifiedPayState.amountReceived}" min="0" oninput="onUnifiedAmtReceivedInput(this.value)" style="width:130px;padding:5px 8px;font-size:15px;font-weight:700;border:1.5px solid var(--grn);border-radius:4px;text-align:right">
        </div>
      </div>
      <div id="ucm_feedback" style="margin-top:6px;font-size:11.5px;font-weight:600"></div>
    </div>
  `;

  calcUnifiedTotals();
}

function toggleUnifiedCategory(cat, val) {
  if (!curUnifiedPayState) return;
  curUnifiedPayState.categories[cat] = val;
  if (!val) {
    if (cat === 'school') curUnifiedPayState.selectedMonths = {};
    if (cat === 'exam') curUnifiedPayState.selectedExams = { September: false, December: false, March: false };
    if (cat === 'admission') curUnifiedPayState.selectedAdmission = false;
  }
  renderUnifiedCollectModalUI();
}

function updateUnifiedRate(type, val) {
  if (!curUnifiedPayState) return;
  const num = Math.max(0, parseFloat(val) || 0);
  curUnifiedPayState.rates[type] = num;
  renderUnifiedCollectModalUI();
}

function toggleUnifiedMonth(key, val) {
  if (!curUnifiedPayState) return;
  if (val) curUnifiedPayState.selectedMonths[key] = true;
  else delete curUnifiedPayState.selectedMonths[key];
  calcUnifiedTotals();
}

function toggleUnifiedExam(mo, val) {
  if (!curUnifiedPayState) return;
  curUnifiedPayState.selectedExams[mo] = val;
  calcUnifiedTotals();
}

function toggleUnifiedAdmission(val) {
  if (!curUnifiedPayState) return;
  curUnifiedPayState.selectedAdmission = val;
  calcUnifiedTotals();
}

function toggleUnifiedArrears(val) {
  if (!curUnifiedPayState) return;
  curUnifiedPayState.selectedArrears = val;
  calcUnifiedTotals();
}

function selectUnifiedAllMonths() {
  if (!curUnifiedPayState) return;
  const s = (DB.students || []).find(x => x.id === curUnifiedPayState.studentId);
  const [startY, endY] = parseSessionYears(curUnifiedPayState.session);
  MONTHS_LIST.forEach((mo, idx) => {
    const yr = (idx < 9) ? startY : endY;
    const key = `${mo}_${yr}`;
    const feeArr = (DB.fees[`${s.id}_${key}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
    const isPaid = feeArr.length > 0 && feeArr.every(f => f.paid);
    if (!isPaid && isPeriodValidForStudent(s, mo, yr)) {
      curUnifiedPayState.selectedMonths[key] = true;
    }
  });
  renderUnifiedCollectModalUI();
}

function selectUnifiedPendingMonths() {
  if (!curUnifiedPayState) return;
  const s = (DB.students || []).find(x => x.id === curUnifiedPayState.studentId);
  const [startY, endY] = parseSessionYears(curUnifiedPayState.session);
  MONTHS_LIST.forEach((mo, idx) => {
    const yr = (idx < 9) ? startY : endY;
    const key = `${mo}_${yr}`;
    if (isFeeRecordCurrentlyDue(mo, yr, curUnifiedPayState.session) && isPeriodValidForStudent(s, mo, yr)) {
      const feeArr = (DB.fees[`${s.id}_${key}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
      const isPaid = feeArr.length > 0 && feeArr.every(f => f.paid);
      if (!isPaid) curUnifiedPayState.selectedMonths[key] = true;
    }
  });
  renderUnifiedCollectModalUI();
}

function clearUnifiedMonths() {
  if (!curUnifiedPayState) return;
  curUnifiedPayState.selectedMonths = {};
  renderUnifiedCollectModalUI();
}

function onUnifiedAmtReceivedInput(val) {
  if (!curUnifiedPayState) return;
  curUnifiedPayState.manualAmtReceived = true;
  curUnifiedPayState.amountReceived = Math.max(0, parseFloat(val) || 0);
  calcUnifiedTotals(true);
}

function calcUnifiedTotals(skipAmtReceivedSync = false) {
  if (!curUnifiedPayState) return;
  const s = (DB.students || []).find(x => x.id === curUnifiedPayState.studentId);
  if (!s) return;

  let subtotal = 0;

  // 1. School Fee
  if (curUnifiedPayState.categories.school) {
    Object.keys(curUnifiedPayState.selectedMonths).forEach(key => {
      const feeArr = (DB.fees[`${s.id}_${key}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
      const isPartial = feeArr.length > 0 && feeArr.some(f => f.partialRemaining > 0);
      const amt = isPartial ? feeArr[0].partialRemaining : curUnifiedPayState.rates.school;
      subtotal += amt;
    });
  }

  // 2. Exam Fee
  if (curUnifiedPayState.categories.exam) {
    Object.entries(curUnifiedPayState.selectedExams).forEach(([mo, isSel]) => {
      if (isSel) subtotal += curUnifiedPayState.rates.exam;
    });
  }

  // 3. Admission Fee
  if (curUnifiedPayState.categories.admission && curUnifiedPayState.selectedAdmission) {
    subtotal += curUnifiedPayState.rates.admission;
  }

  // 4. Arrears
  if (curUnifiedPayState.selectedArrears && curUnifiedPayState.arrearsAmount > 0) {
    subtotal += curUnifiedPayState.arrearsAmount;
  }

  const lateFee = Math.max(0, parseFloat(document.getElementById('ucm_late_fee')?.value) || 0);
  const discVal = Math.max(0, parseFloat(document.getElementById('ucm_disc')?.value) || 0);
  curUnifiedPayState.lateFee = lateFee;
  curUnifiedPayState.discountAmt = discVal;

  const netPayable = Math.max(0, subtotal + lateFee - discVal);

  if (!skipAmtReceivedSync && !curUnifiedPayState.manualAmtReceived) {
    curUnifiedPayState.amountReceived = netPayable;
    const rInp = document.getElementById('ucm_amt_received');
    if (rInp) rInp.value = netPayable;
  }

  const subEl = document.getElementById('ucm_subtotal');
  const netEl = document.getElementById('ucm_net');
  const fNetEl = document.getElementById('ucm_footer_net');
  if (subEl) subEl.textContent = '₹' + subtotal.toLocaleString('en-IN');
  if (netEl) netEl.textContent = '₹' + netPayable.toLocaleString('en-IN');
  if (fNetEl) fNetEl.textContent = '₹' + netPayable.toLocaleString('en-IN');

  const amtReceived = curUnifiedPayState.amountReceived;
  const fbEl = document.getElementById('ucm_feedback');
  if (fbEl) {
    if (amtReceived < netPayable) {
      fbEl.style.color = '#d35400';
      fbEl.textContent = `⚠️ Partial Payment: Remaining balance ₹${(netPayable - amtReceived).toLocaleString('en-IN')} will stay due.`;
    } else {
      fbEl.style.color = 'var(--grn)';
      fbEl.textContent = '✓ Full payment confirmed.';
    }
  }
}

let _lastPaymentSubmission = null;

function isHistoricalSession(targetSess) {
  const activeSess = (DB && DB.settings && DB.settings.currentSession) || '';
  if (!activeSess || !targetSess || targetSess === activeSess) return false;
  const [tStart] = parseSessionYears(targetSess);
  const [aStart] = parseSessionYears(activeSess);
  return tStart > 0 && aStart > 0 && tStart < aStart;
}

async function procUnifiedPayment() {
  if (isPaymentProcessing) return;
  if (!curUnifiedPayState || !curUnifiedPayStudentId) return;
  const s = (DB.students || []).find(x => x.id === curUnifiedPayStudentId);
  if (!s) return;

  const confirmBtn = document.getElementById('unifiedCollectConfirmBtn');
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Processing...';
  }
  isPaymentProcessing = true;
  let txSnapshot = null;
  try {

  const dt = document.getElementById('ucm_dt')?.value || new Date().toISOString().split('T')[0];
  const md = document.getElementById('ucm_md')?.value || 'Cash';
  const lateFee = curUnifiedPayState.lateFee;
  const discAmt = curUnifiedPayState.discountAmt;
  const discReason = (curUnifiedPayState.discountReason || document.getElementById('ucm_disc_reason')?.value || '').trim();

  if (discAmt > 0 && !discReason) {
    toast('Please provide a discount reason for the concession.', 'warning');
    return;
  }
  const curSess = curUnifiedPayState.session;
  const [startY, endY] = parseSessionYears(curSess);

  // Compile items to pay
  const paymentItems = [];

  // 1. School Months
  if (curUnifiedPayState.categories.school) {
    Object.keys(curUnifiedPayState.selectedMonths).forEach(key => {
      const [mo, yr] = key.split('_');
      const feeArr = (DB.fees[`${s.id}_${key}`] || []).filter(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
      const isPartial = feeArr.length > 0 && feeArr.some(f => f.partialRemaining > 0);
      const amt = isPartial ? feeArr[0].partialRemaining : curUnifiedPayState.rates.school;
      paymentItems.push({
        type: 'School Fee',
        month: mo,
        year: parseInt(yr),
        baseAmount: amt,
        period: `${mo} ${yr}`,
        feeKey: `${s.id}_${key}`
      });
    });
  }

  // 2. Exam Fees
  if (curUnifiedPayState.categories.exam) {
    Object.entries(curUnifiedPayState.selectedExams).forEach(([mo, isSel]) => {
      if (isSel) {
        const yr = (mo === 'March') ? endY : startY;
        paymentItems.push({
          type: 'Exam Fee',
          month: mo,
          year: yr,
          baseAmount: curUnifiedPayState.rates.exam,
          period: `${mo} ${yr}`,
          feeKey: `${s.id}_${mo}_${yr}`
        });
      }
    });
  }

  // 3. Admission Fee
  if (curUnifiedPayState.categories.admission && curUnifiedPayState.selectedAdmission) {
    paymentItems.push({
      type: 'Admission Fee',
      month: 'April',
      year: startY,
      baseAmount: curUnifiedPayState.rates.admission,
      period: `Session ${curSess}`,
      feeKey: `${s.id}_April_${startY}`
    });
  }

  // 4. Arrears
  if (curUnifiedPayState.selectedArrears && curUnifiedPayState.arrearsAmount > 0) {
    paymentItems.push({
      type: 'Previous Arrears',
      month: 'Opening',
      year: startY,
      baseAmount: curUnifiedPayState.arrearsAmount,
      period: 'Previous Session Arrears',
      feeKey: 'arrears'
    });
  }

  if (paymentItems.length === 0) {
    toast('Please select at least one fee item to collect!', 'warning');
    return;
  }

  const subtotal = paymentItems.reduce((sum, it) => sum + it.baseAmount, 0);

  if (discAmt > subtotal + lateFee) {
    toast(`Discount cannot exceed total payable fee amount (₹${subtotal + lateFee})!`, 'warning');
    return;
  }

  const netPayable = Math.max(0, subtotal + lateFee - discAmt);
  let amtReceived = netPayable;
  let amtReceivedVal = NaN;
  if (curUnifiedPayState.manualAmtReceived && curUnifiedPayState.amountReceived !== undefined) {
    amtReceivedVal = curUnifiedPayState.amountReceived;
  } else {
    const amtReceivedInp = document.getElementById('ucm_amt_received');
    if (amtReceivedInp && amtReceivedInp.value !== '') {
      amtReceivedVal = parseFloat(amtReceivedInp.value);
    }
  }

  if (!isNaN(amtReceivedVal)) {
    if (amtReceivedVal < 0) {
      toast('Amount received cannot be negative!', 'warning');
      return;
    }
    if (amtReceivedVal > netPayable) {
      toast(`Amount received cannot exceed net payable amount (₹${netPayable})!`, 'warning');
      return;
    }
    amtReceived = amtReceivedVal;
  }

  // Historical session protection: block direct modification of historical session fee records
  if (typeof isHistoricalSession === 'function' && isHistoricalSession(curSess) && paymentItems.some(it => it.feeKey !== 'arrears')) {
    toast(`Session ${curSess} is a protected historical session. Please collect past balances via Previous Session Arrears in the active session.`, 'warning');
    return;
  }

  // Transaction-fingerprinted duplicate guard (blocks identical double-submit, allows different months/instalments)
  const itemSig = paymentItems.map(it => `${it.feeKey}:${it.type}:${it.baseAmount}`).sort().join('|');
  const txFingerprint = `${s.id}::${amtReceived}::${itemSig}`;
  const nowTs = Date.now();
  if (_lastPaymentSubmission &&
      _lastPaymentSubmission.fingerprint === txFingerprint &&
      (nowTs - _lastPaymentSubmission.timestamp < 4000)) {
    toast('Duplicate payment submission prevented. Please wait a moment.', 'warning');
    return;
  }

  // Transport separation guard: ensure no transport fee items enter school fee payment
  if (paymentItems.some(it => it.type === 'Transport Fee' || it.type === 'Van Fee')) {
    throw new Error('Transport fees must be collected through the Transport Fees module.');
  }

  // Take atomic snapshot before any financial mutations
  txSnapshot = {
    feesJson: JSON.stringify(DB.fees || {}),
    paymentsJson: JSON.stringify(DB.payments || []),
    feeConfigJson: JSON.stringify(DB.feeConfig || {}),
    nextReceiptSeq: DB.nextReceiptSeq
  };

  const receiptNo = getNextReceiptNumber();

  // Proportional distribution of discount and late fee across payment items
  let remainingPaidPool = amtReceived;
  let remainingDiscPool = discAmt;
  let remainingLatePool = lateFee;
  let totalRemainingDueAll = 0;

  paymentItems.forEach((it, idx) => {
    // Proportional discount and late fee
    let itDisc = 0;
    let itLate = 0;
    if (idx === paymentItems.length - 1) {
      itDisc = remainingDiscPool;
      itLate = remainingLatePool;
    } else if (subtotal > 0) {
      itDisc = Math.min(it.baseAmount, Math.round((it.baseAmount / subtotal) * discAmt));
      itLate = Math.round((it.baseAmount / subtotal) * lateFee);
      remainingDiscPool = Math.max(0, remainingDiscPool - itDisc);
      remainingLatePool = Math.max(0, remainingLatePool - itLate);
    }
    it.discount = itDisc;
    it.discountReason = itDisc > 0 ? discReason : '';
    it.lateFee = itLate;
    const itNetPayable = Math.max(0, it.baseAmount + itLate - itDisc);
    it.netPayable = itNetPayable;

    // Distribute cash received up to this item's net payable
    const allocated = Math.min(itNetPayable, remainingPaidPool);
    it.paidAmount = allocated;
    remainingPaidPool = Math.max(0, remainingPaidPool - allocated);

    const itRemaining = Math.max(0, itNetPayable - allocated);
    it.remainingDue = itRemaining;
    totalRemainingDueAll += itRemaining;

    if (it.feeKey === 'arrears') {
      // Deduct from detailed past fee records if present
      let remainingToDeduct = allocated + itDisc;
      const [curStartY] = parseSessionYears(curSess);
      ensurePerformanceIndices();
      const stFees = _idxFeesByStudent.get(s.id) || [];
      for (const { key: k, arr } of stFees) {
        if (remainingToDeduct <= 0) break;
        const parts = k.split('_');
        const mo = parts[1], yr = parseInt(parts[2]);
        const mIdx = MONTHS_LIST.indexOf(mo);
        const feeStartY = (mIdx < 9) ? yr : yr - 1;
        if (feeStartY < curStartY && Array.isArray(arr)) {
          for (const f of arr) {
            if (remainingToDeduct <= 0) break;
            if (f.enabled !== false && !f.paid && f.type !== 'Van Fee' && f.type !== 'Transport Fee') {
              const amt = Number(f.amount) || 0;
              const priorPaid = Number(f.partialPaid) || 0;
              const due = (f.partialRemaining !== undefined && f.partialRemaining !== null) ? Number(f.partialRemaining) : (amt - priorPaid);
              if (due > 0) {
                const deduct = Math.min(due, remainingToDeduct);
                f.partialPaid = priorPaid + deduct;
                f.partialRemaining = Math.max(0, due - deduct);
                if (f.partialRemaining === 0) f.paid = true;
                f.receiptNo = receiptNo;
                f.date = dt;
                f.mode = md;
                remainingToDeduct -= deduct;
              }
            }
          }
        }
      }
      // Also deduct from manually configured previous arrears
      const curArrears = getStudentPreviousArrears(s.id);
      if (curArrears > 0) {
        setStudentPreviousArrears(s.id, Math.max(0, curArrears - (allocated + itDisc)));
      }
      invalidatePerformanceIndices();
    } else {
      // Update DB.fees entry
      if (!DB.fees[it.feeKey]) {
        initFeeLedger(s, it.month, it.year);
      }
      const arr = DB.fees[it.feeKey];
      if (!Array.isArray(arr)) {
        throw new Error(`Fee ledger for ${it.period || it.feeKey} is protected or unavailable.`);
      }
      let f = arr.find(x => x.type === it.type || (it.type === 'School Fee' && x.type === 'Tuition Fee'));
      if (!f) {
        f = { type: it.type, amount: it.baseAmount, paid: false, enabled: true };
        arr.push(f);
      } else if (!f.paid && !(f.partialPaid > 0) && it.baseAmount > 0) {
        f.amount = it.baseAmount;
      }

      const fullFeeAmount = Number(f.amount) || Number(it.baseAmount) || 0;
      const priorDiscount = Number(f.discount) || 0;
      const priorPaid = (f.partialPaid !== undefined && f.partialPaid !== null)
        ? Number(f.partialPaid)
        : (f.paid ? Math.max(0, fullFeeAmount - priorDiscount) : 0);

      const newCumulativeDiscount = priorDiscount + itDisc;
      const newCumulativePaid = priorPaid + allocated;
      const totalPayableFee = fullFeeAmount + itLate;
      const feeRemaining = Math.max(0, totalPayableFee - newCumulativeDiscount - newCumulativePaid);

      f.date = dt;
      f.mode = (itNetPayable === 0 && allocated === 0) ? 'Waived' : md;
      f.receiptNo = receiptNo;
      f.discount = newCumulativeDiscount;
      if (itDisc > 0 && discReason) f.discountReason = discReason;
      f.partialPaid = newCumulativePaid;
      f.partialRemaining = feeRemaining;
      if (itLate > 0) f.lateFee = (Number(f.lateFee) || 0) + itLate;

      if (feeRemaining === 0) {
        f.paid = true;
      } else {
        f.paid = false;
      }
    }
  });

  let paymentStatus = 'FULL PAYMENT';
  let receiptDescription = '';

  if (totalRemainingDueAll === 0) {
    if (netPayable === 0 && amtReceived === 0) {
      paymentStatus = 'FEE WAIVED';
      receiptDescription = `Fee completely waived via authorized discount. Remaining amount due: ₹0.`;
    } else {
      paymentStatus = 'FULL PAYMENT';
      receiptDescription = paymentItems.length === 1
        ? `Full payment received for ${paymentItems[0].type} (${paymentItems[0].period}). Remaining amount due: ₹0.`
        : `Full payment received for ${paymentItems.length} fee items. Remaining amount due: ₹0.`;
    }
  } else {
    paymentStatus = 'PARTIAL PAYMENT';
    if (paymentItems.length === 1) {
      receiptDescription = `Partial payment received for ${paymentItems[0].type} (${paymentItems[0].period}). Remaining amount due: ₹${totalRemainingDueAll.toLocaleString('en-IN')}.`;
    } else {
      const breakdownText = paymentItems
        .filter(it => it.remainingDue > 0)
        .map(it => `${it.type} (${it.period}): ₹${it.remainingDue.toLocaleString('en-IN')}`)
        .join(', ');
      receiptDescription = `Partial payment received. Remaining amount due: ₹${totalRemainingDueAll.toLocaleString('en-IN')} (${breakdownText}).`;
    }
  }

  // Record in DB.payments
  if (!DB.payments) DB.payments = [];
  const primaryCategory = paymentItems.length === 1 ? paymentItems[0].type : 'Combined Fee';
  const displayPeriod = paymentItems.map(it => `${it.type} (${it.period})`).join(', ');

  DB.payments.push({
    receiptNo: receiptNo,
    studentId: s.id,
    studentName: s.name,
    admno: s.admno,
    cls: s.cls,
    section: s.section || 'A',
    amount: amtReceived,
    baseSubtotal: subtotal,
    lateFee: lateFee,
    discountAmt: discAmt,
    discountReason: discReason,
    mode: md,
    date: dt,
    category: primaryCategory,
    period: displayPeriod,
    session: curSess,
    paymentStatus: paymentStatus,
    receiptDescription: receiptDescription,
    totalRemainingDue: totalRemainingDueAll,
    items: paymentItems,
    reversed: false,
    voidReason: '',
    voidDate: ''
  });

    const saveOk = await saveDB(true);
    if (saveOk !== true) {
      throw new Error('Failed to persist payment to database.');
    }
    _lastPaymentSubmission = { fingerprint: txFingerprint, timestamp: Date.now() };
    closeM('unifiedCollectM');

    renderFeD();
    logActivity('Payment Recorded', `Collected ₹${amtReceived} for ${s.name} - Receipt #${receiptNo} (${paymentStatus})`);
    toast(`Payment confirmed successfully! Receipt #${receiptNo}`, 'success');

    showReceiptModal(receiptNo);
  } catch (err) {
    console.error('[Fee Safety] Payment transaction failed, rolling back:', err);
    if (txSnapshot) {
      DB.fees = JSON.parse(txSnapshot.feesJson);
      DB.payments = JSON.parse(txSnapshot.paymentsJson);
      DB.feeConfig = JSON.parse(txSnapshot.feeConfigJson);
      DB.nextReceiptSeq = txSnapshot.nextReceiptSeq;
      invalidatePerformanceIndices();
    }
    toast('Payment failed: ' + (err.message || 'Transaction rolled back safely without partial writes.'), 'error');
  } finally {
    isPaymentProcessing = false;
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = '✓ Confirm & Generate Receipt';
    }
  }
}

// 4. STUDENT PAYMENT HISTORY POPUP
function openPaymentHistoryModal(sid) {
  const targetId = sid || curFSid;
  if (!targetId || targetId === 'all') {
    toast('Please select a student from the dropdown first', 'warning');
    return;
  }
  const s = (DB.students || []).find(x => x.id === targetId);
  if (!s) {
    toast('Student not found', 'error');
    return;
  }

  const bodyEl = document.getElementById('paymentHistoryBody');
  if (!bodyEl) return;

  let receiptMap = {};

  (DB.payments || []).filter(p => p.studentId === s.id || String(p.admno) === String(s.admno)).forEach(p => {
    let displayPeriod = p.period;
    if (Array.isArray(p.items) && p.items.length > 0) {
      const g = groupReceiptItems(p.items);
      displayPeriod = g.map(it => `${it.type} (${it.period})`).join(', ');
    }
    receiptMap[p.receiptNo] = {
      receiptNo: p.receiptNo,
      date: p.date || '–',
      mode: p.mode || 'Cash',
      period: displayPeriod || p.month || '–',
      category: p.category || 'School Fee',
      total: Number(p.amount) || 0,
      reversed: p.reversed === true
    };
  });

  Object.entries(DB.fees || {}).forEach(([k, arr]) => {
    if (!k.startsWith(s.id + '_') || !Array.isArray(arr)) return;
    const parts = k.split('_');
    const mo = parts[1], yr = parts[2];
    arr.filter(f => f.paid).forEach((f, idx) => {
      const rNo = f.receiptNo || ('REC-LEGACY-' + k + '-' + idx);
      if (!receiptMap[rNo]) {
        receiptMap[rNo] = {
          receiptNo: f.receiptNo || '–',
          date: f.date || '–',
          mode: f.mode || 'Cash',
          period: `${mo} ${yr}`,
          category: f.type,
          total: Number(f.amount) || 0,
          reversed: false
        };
      }
    });
  });

  const histRows = Object.values(receiptMap).sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  bodyEl.innerHTML = `
    <!-- Student Header -->
    <div style="background:var(--bg,#f8fafc);border-radius:8px;padding:10px 14px;margin-bottom:12px;border:1px solid var(--bdr,#e2e8f0);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;flex-shrink:0">
      <div style="display:flex;align-items:center;gap:10px">
        <div id="histModalAvatarWrap" style="width:38px;height:38px;border-radius:50%;border:1px solid var(--bdr);background:var(--card);overflow:hidden;display:flex;align-items:center;justify-content:center;flex-shrink:0">
          <span id="histModalAvatarInitials" style="font-size:12px;font-weight:700;color:var(--txt2)">${(s.name || '?').split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase()}</span>
          <img id="histModalAvatarImg" src="" alt="${s.name}" style="display:none;width:100%;height:100%;object-fit:cover">
        </div>
        <div>
          <strong style="font-size:13.5px;color:var(--txt)">${escapeHtml(s.name)}</strong>
          <span style="font-size:12px;color:var(--txt2);margin-left:8px">Adm No: <strong style="color:var(--txt)">${escapeHtml(s.admno)}</strong> | Class: <strong>${clL(s.cls)}</strong> (Sec ${escapeHtml(s.section || 'A')}) | Father: <strong>${escapeHtml(s.father || '–')}</strong></span>
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <span class="chip cb2" style="font-size:11px;padding:3px 8px">Total Payments: <strong>${histRows.length}</strong></span>
      </div>
    </div>

    <!-- Payments Table Container -->
    <div class="tw" style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;border:1px solid var(--bdr);border-radius:6px;background:var(--card,#fff)">
      <table style="font-size:12px;width:100%;border-collapse:collapse;table-layout:auto">
        <thead style="position:sticky;top:0;background:var(--bg,#f8fafc);z-index:2;box-shadow:0 1px 2px rgba(0,0,0,0.05)">
          <tr>
            <th style="padding:8px 8px;white-space:nowrap;width:85px;text-align:left">Date</th>
            <th style="padding:8px 8px;white-space:nowrap;width:130px;text-align:left">Receipt #</th>
            <th style="padding:8px 10px;text-align:left">Month/Period</th>
            <th style="padding:8px 8px;white-space:nowrap;width:95px;text-align:left">Category</th>
            <th style="padding:8px 6px;white-space:nowrap;width:60px;text-align:center">Mode</th>
            <th style="padding:8px 8px;white-space:nowrap;width:85px;text-align:right">Amount</th>
            <th style="padding:8px 6px;white-space:nowrap;width:65px;text-align:center">Status</th>
            <th style="padding:8px 8px;white-space:nowrap;width:125px;text-align:center">Action</th>
          </tr>
        </thead>
        <tbody>
          ${histRows.length === 0 ? '<tr><td colspan="8" class="empty" style="padding:24px;text-align:center">No past payment records found for this student.</td></tr>' : histRows.map(r => {
            let periodHtml = '';
            if (typeof r.period === 'string' && r.period.includes('), ')) {
              periodHtml = r.period.split('), ').map((item, idx, arr) => {
                const full = item + (idx < arr.length - 1 ? ')' : '');
                return `<div style="margin:2px 0;line-height:1.35;word-break:break-word;font-size:11.5px">${escapeHtml(full)}</div>`;
              }).join('');
            } else {
              periodHtml = `<div style="line-height:1.35;word-break:break-word;font-size:11.5px">${escapeHtml(r.period || '–')}</div>`;
            }

            return `
            <tr style="border-bottom:1px solid var(--bdr,#e2e8f0)">
              <td style="padding:7px 8px;white-space:nowrap;font-size:11.5px">${escapeHtml(r.date)}</td>
              <td style="padding:7px 8px;white-space:nowrap"><strong style="font-size:11.5px;color:${r.reversed ? 'var(--red)' : 'var(--pri,#1e3a8a)'}">${escapeHtml(r.receiptNo)}</strong></td>
              <td style="padding:7px 10px;white-space:normal;word-break:break-word">${periodHtml}</td>
              <td style="padding:7px 8px;white-space:nowrap;font-size:11.5px">${escapeHtml(r.category)}</td>
              <td style="padding:7px 6px;white-space:nowrap;text-align:center;font-size:11.5px">${escapeHtml(r.mode)}</td>
              <td style="padding:7px 8px;white-space:nowrap;text-align:right;font-weight:700;font-size:12px;color:${r.reversed ? 'var(--txt2)' : 'var(--grn)'};${r.reversed ? 'text-decoration:line-through' : ''}">₹${Number(r.total || 0).toLocaleString('en-IN')}</td>
              <td style="padding:7px 6px;white-space:nowrap;text-align:center">${r.reversed ? '<span class="chip cr" style="font-size:10px;padding:2px 6px">VOID</span>' : '<span class="chip cg" style="font-size:10px;padding:2px 6px">Paid</span>'}</td>
              <td style="padding:7px 8px;white-space:nowrap;text-align:center">
                <div style="display:inline-flex;gap:4px;justify-content:center">
                  <button class="btn bo bsm" onclick="showReceiptModal('${escapeHtml(r.receiptNo)}')" title="Preview receipt" style="font-size:10.5px;padding:3px 6px;white-space:nowrap">🧾 Receipt</button>
                  <button class="btn bo bsm" onclick="printReceiptByNumber('${escapeHtml(r.receiptNo)}', 'a4')" title="Print A4 receipt" style="font-size:10.5px;padding:3px 6px;white-space:nowrap">🖨 Print</button>
                </div>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;

  if (s.photo) {
    resolveStudentPhotoUrl(s.photo).then(uri => {
      const img = document.getElementById('histModalAvatarImg');
      const init = document.getElementById('histModalAvatarInitials');
      if (uri && img) {
        img.src = uri;
        img.style.display = 'block';
        if (init) init.style.display = 'none';
      }
    });
  }

  openM('paymentHistoryM');
}

// Harmless stubs for legacy / removed advanced modals
function openPaymentConfirmation() {}
function commitFinalizedPayment() {}
function showConfiguredFeeDetail() {}
function showPaidFeeDetail() {}
function showOutstandingFeeDetail() {}
function showArrearsDetailModal() {}

// Payment Void / Reversal Logic
function openVoidPaymentModal(receiptNo) {
  const p = (DB.payments || []).find(x => x.receiptNo === receiptNo);
  if (!p) {
    toast('Payment record not found for #' + receiptNo, 'error');
    return;
  }

  curVoidReceiptNo = receiptNo;
  const detEl = document.getElementById('voidPayDetails');
  if (detEl) {
    detEl.innerHTML = `
      <div style="background:var(--rl);border:1px solid #f5b7b1;border-radius:8px;padding:12px">
        <div style="font-weight:700;font-size:14px;color:var(--red)">Receipt #${p.receiptNo}</div>
        <div style="font-size:12px;margin-top:2px"><strong>Student:</strong> ${p.studentName} (Adm: ${p.admno}) | ${clL(p.cls)} (Sec ${p.section || 'A'})</div>
        <div style="font-size:12px"><strong>Amount Collected:</strong> ₹${Number(p.amount).toLocaleString('en-IN')} (${p.mode}) | <strong>Date:</strong> ${p.date}</div>
        <div style="font-size:12px"><strong>Category:</strong> ${p.category} | <strong>Period:</strong> ${p.period}</div>
      </div>`;
  }

  const reasonInp = document.getElementById('void_reason_input');
  if (reasonInp) reasonInp.value = '';

  openM('voidPayM');
}

function procVoidPayment() {
  if (!curVoidReceiptNo) return;
  const reason = document.getElementById('void_reason_input')?.value.trim();
  if (!reason) {
    toast('Mandatory reversal reason is required to void a payment!', 'error');
    return;
  }

  const p = (DB.payments || []).find(x => x.receiptNo === curVoidReceiptNo);
  if (!p) {
    toast('Payment record not found!', 'error');
    return;
  }

  if (p.reversed) {
    toast('Payment has already been voided!', 'warning');
    closeM('voidPayM');
    return;
  }

  const s = (DB.students || []).find(x => x.id === p.studentId);
  const cfg = s ? getStudentFeeConfig(s.id) : null;
  const today = new Date().toISOString().split('T')[0];

  // 1. Mark payment record as VOID
  p.reversed = true;
  p.voidReason = reason;
  p.voidDate = today;

  // 2. Restore previous arrears if this payment collected arrears (BUG-002 fix)
  if (Array.isArray(p.items)) {
    p.items.forEach(it => {
      if (it.type === 'Previous Arrears') {
        const arrearsAmt = (it.paidAmount !== undefined && it.paidAmount !== null)
          ? Number(it.paidAmount)
          : (Number(it.baseAmount) || 0);
        if (arrearsAmt > 0 && s) {
          const curArrears = getStudentPreviousArrears(s.id);
          setStudentPreviousArrears(s.id, curArrears + arrearsAmt);
        }
      }
    });
  } else if (p.category === 'Previous Arrears' && s) {
    const curArrears = getStudentPreviousArrears(s.id);
    setStudentPreviousArrears(s.id, curArrears + (Number(p.amount) || 0));
  }

  // 3. Reconcile fee records in DB.fees based on remaining active non-reversed payments (BUG-003 fix)
  if (s) {
    Object.entries(DB.fees || {}).forEach(([k, arr]) => {
      if (!k.startsWith(s.id + '_') || !Array.isArray(arr)) return;
      const parts = k.split('_');
      const mo = parts[1];
      const yr = parseInt(parts[2]);

      arr.forEach(f => {
        // Query remaining valid non-reversed payment contributions for this student & fee item
        let remPaid = 0;
        let remDiscount = 0;
        let lastReceipt = '';
        let lastDate = '';
        let lastMode = '';

        (DB.payments || []).forEach(otherP => {
          if (otherP.reversed || String(otherP.studentId) !== String(s.id)) return;
          if (Array.isArray(otherP.items) && otherP.items.length > 0) {
            otherP.items.forEach(it => {
              const matchKey = (it.feeKey === k) || (it.month === mo && Number(it.year) === yr);
              const matchType = (it.type === f.type) || (it.type === 'School Fee' && f.type === 'Tuition Fee');
              if (matchKey && matchType) {
                const paidVal = (it.paidAmount !== undefined && it.paidAmount !== null)
                  ? Number(it.paidAmount)
                  : (Number(it.baseAmount) || 0);
                const discVal = Number(it.discount) || 0;
                remPaid += paidVal;
                remDiscount += discVal;
                lastReceipt = otherP.receiptNo || lastReceipt;
                lastDate = otherP.date || lastDate;
                lastMode = otherP.mode || lastMode;
              }
            });
          } else if (otherP.category === f.type && otherP.period && otherP.period.includes(mo)) {
            remPaid += (Number(otherP.amount) || 0);
            remDiscount += (Number(otherP.discountAmt) || 0);
            lastReceipt = otherP.receiptNo || lastReceipt;
            lastDate = otherP.date || lastDate;
            lastMode = otherP.mode || lastMode;
          }
        });

        const fullFee = Number(f.amount) || 0;
        f.discount = remDiscount;
        const totalSettled = remPaid + remDiscount;
        if (totalSettled >= fullFee && fullFee > 0) {
          f.paid = true;
          f.partialPaid = remPaid;
          f.partialRemaining = 0;
          f.receiptNo = lastReceipt;
          f.date = lastDate;
          f.mode = lastMode;
        } else if (remPaid > 0 || remDiscount > 0) {
          f.paid = false;
          f.partialPaid = remPaid;
          f.partialRemaining = Math.max(0, fullFee - remDiscount - remPaid);
          f.receiptNo = lastReceipt;
          f.date = lastDate;
          f.mode = lastMode;
        } else {
          // If this fee item was touched by the voided receipt (or has no payments remaining)
          if (f.receiptNo === curVoidReceiptNo || !remPaid) {
            f.paid = false;
            f.receiptNo = '';
            f.date = '';
            f.mode = '';
            f.discount = 0;
            delete f.partialPaid;
            delete f.partialRemaining;
          }
        }
      });
    });
  }

  // 4. Reverse advance balance changes
  if (cfg) {
    if (p.excessAdvance > 0) {
      cfg.advanceBalance = Math.max(0, (cfg.advanceBalance || 0) - p.excessAdvance);
    }
    if (p.advanceApplied > 0) {
      cfg.advanceBalance = (cfg.advanceBalance || 0) + p.advanceApplied;
    }
  }

  saveDB(true);
  closeM('voidPayM');
  logActivity('Payment Voided', `Voided receipt #${p.receiptNo} for ${p.studentName}. Reason: ${reason}`);
  toast(`Receipt #${p.receiptNo} has been marked VOID and dues restored!`, 'warning');
  renderFeD();
}

// Receipt Modal & Formats (A4 Formal & Thermal 80mm)
function showSingleReceipt(idx) {
  if (!curFSid) return;
  const fees = DB.fees[feK()].filter(f => f.enabled !== false);
  const f = fees[idx];
  if (f && f.receiptNo) {
    showReceiptModal(f.receiptNo);
  }
}

function showReceiptModal(receiptNo) {
  activeReceiptNo = receiptNo;
  const rcB = document.getElementById('rcB');
  if (!rcB) return;
  rcB.innerHTML = buildReceiptHTML(receiptNo, 'preview');
  openM('rcC');
}

function printActiveReceipt(format = 'a4') {
  if (!activeReceiptNo) return;
  printReceiptByNumber(activeReceiptNo, format);
}

function printRcpt() {
  printActiveReceipt('a4');
}
function printRcptA4() {
  printActiveReceipt('a4');
}
function printRcptThermal() {
  printActiveReceipt('thermal');
}

function buildReceiptHTML(receiptNo, mode = 'preview') {
  const settings = DB.settings || {};
  let matchingItems = [];
  let studentObj = null;
  let paymentRecord = (DB.payments || []).find(p => p.receiptNo === receiptNo);

  if (paymentRecord && Array.isArray(paymentRecord.items) && paymentRecord.items.length > 0) {
    matchingItems = paymentRecord.items.map(it => ({
      month: it.month,
      year: it.year,
      type: it.type,
      amount: Number(it.paidAmount !== undefined ? it.paidAmount : it.baseAmount) || 0,
      baseAmount: Number(it.baseAmount) || 0,
      discount: Number(it.discount) || 0,
      discountReason: it.discountReason || paymentRecord.discountReason || '',
      session: it.session || paymentRecord.session || '',
      paidAmount: Number(it.paidAmount !== undefined ? it.paidAmount : it.baseAmount) || 0,
      remainingDue: Number(it.remainingDue) || 0,
      period: it.period || (it.month ? `${it.month} ${it.year}` : '–'),
      date: paymentRecord.date,
      mode: paymentRecord.mode || 'Cash'
    }));
  } else {
    Object.entries(DB.fees || {}).forEach(([k, arr]) => {
      if (!Array.isArray(arr)) return;
      const parts = k.split('_');
      const sid = parseInt(parts[0]), mo = parts[1], yr = parts[2];
      arr.forEach(f => {
        if (f.receiptNo === receiptNo) {
          const baseAmt = Number(f.amount) || 0;
          const disc = Number(f.discount) || 0;
          const paid = (f.partialPaid !== undefined && f.partialPaid !== null)
            ? Number(f.partialPaid)
            : (f.paid ? Math.max(0, baseAmt - disc) : 0);
          const rem = (f.partialRemaining !== undefined && f.partialRemaining !== null)
            ? Number(f.partialRemaining)
            : (f.paid ? 0 : Math.max(0, baseAmt - disc - paid));
          matchingItems.push({
            month: mo,
            year: yr,
            type: f.type,
            amount: paid,
            baseAmount: baseAmt,
            discount: disc,
            discountReason: f.discountReason || '',
            session: f.session || '',
            paidAmount: paid,
            remainingDue: rem,
            period: `${mo} ${yr}`,
            date: f.date,
            mode: f.mode || 'Cash'
          });
          if (!studentObj) studentObj = (DB.students || []).find(s => s.id === sid);
        }
      });
    });
  }

  if (!studentObj && paymentRecord) {
    studentObj = (DB.students || []).find(s => s.id === paymentRecord.studentId || s.admno === paymentRecord.admno);
  }
  if (!studentObj && curFSid) {
    studentObj = (DB.students || []).find(s => s.id === curFSid);
  }

  const s = studentObj || { name: 'Student', admno: '–', cls: '–', section: 'A', father: '–' };
  const payDate = paymentRecord?.date || matchingItems[0]?.date || new Date().toISOString().split('T')[0];
  const payMode = paymentRecord?.mode || matchingItems[0]?.mode || 'Cash';
  const grandTotal = paymentRecord ? Number(paymentRecord.amount) : matchingItems.reduce((a, it) => a + it.amount, 0);
  const isVoid = paymentRecord?.reversed === true;
  const inWords = numberToWordsINR(grandTotal);

  // Determine badge and banner
  let badgeText = '';
  if (isVoid) {
    badgeText = 'VOID / CANCELLED';
  } else if (paymentRecord?.paymentStatus === 'PARTIAL PAYMENT' || (paymentRecord?.totalRemainingDue > 0)) {
    badgeText = 'PARTIAL PAYMENT';
  } else if (paymentRecord?.paymentStatus === 'FEE WAIVED' || (grandTotal === 0 && paymentRecord?.discountAmt > 0)) {
    badgeText = 'FEE WAIVED';
  }

  const receiptDesc = paymentRecord?.receiptDescription || (
    isVoid ? `This receipt was voided on ${paymentRecord?.voidDate || ''}. Reason: ${paymentRecord?.voidReason || ''}` :
    (badgeText === 'PARTIAL PAYMENT' ? `Partial payment received. Remaining amount due: ₹${(paymentRecord?.totalRemainingDue || 0).toLocaleString('en-IN')}.` :
    (badgeText === 'FEE WAIVED' ? 'Fee completely waived via authorized discount. Remaining amount due: ₹0.' :
    'Full payment received. Remaining amount due: ₹0.'))
  );

  const logoHtml = settings.schoolLogo
    ? `<img src="${settings.schoolLogo}" style="width:48px;height:48px;border-radius:50%;object-fit:cover;margin-bottom:4px" onerror="this.style.display='none'">`
    : '';

  // Itemized breakdown rows (with consecutive month grouping)
  const displayItems = groupReceiptItems(matchingItems);

  return `
    <div style="position:relative;border:1.5px solid ${isVoid ? '#555' : '#222'};border-radius:4px;padding:16px 18px;background:#fff;color:#111;font-family:Arial,-apple-system,sans-serif;box-sizing:border-box">
      ${isVoid ? `<div style="border:1.5px solid #222;background:#fbfbfb;border-radius:4px;padding:6px 10px;text-align:center;font-weight:700;font-size:11.5px;margin-bottom:10px;color:#111">
        *** VOID / CANCELLED RECEIPT ***<br>
        <span style="font-size:10.5px;font-weight:normal;color:#444">Cancellation Date: ${escapeHtml(paymentRecord.voidDate || '–')} | Reason: ${escapeHtml(paymentRecord.voidReason || '–')}</span>
      </div>` : ''}

      <div style="text-align:center;border-bottom:1.5px solid #222;padding-bottom:10px;margin-bottom:12px">
        ${logoHtml}
        <div style="font-weight:700;font-size:17px;color:#111;letter-spacing:0.3px">${escapeHtml(settings.schoolName || 'School Management System')}</div>
        <div style="font-size:11px;color:#555;margin-top:2px">${escapeHtml(settings.schoolAddr || '')}${settings.schoolPhone ? ` | Contact: ${escapeHtml(settings.schoolPhone)}` : ''}</div>
        <div style="margin-top:8px;display:flex;justify-content:center;gap:6px;align-items:center">
          <span style="display:inline-block;padding:2px 10px;border:1px solid #333;font-size:10.5px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#111;border-radius:3px">OFFICIAL FEE RECEIPT</span>
          ${badgeText ? `<span style="display:inline-block;padding:2px 8px;border:1px solid #555;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#222;border-radius:3px;text-transform:uppercase">${escapeHtml(badgeText)}</span>` : ''}
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;column-gap:14px;row-gap:2px;margin-bottom:10px;font-size:11.5px">
        <div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Receipt Number</span><strong style="color:#111">${escapeHtml(receiptNo)}</strong></div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Student Name</span><strong style="color:#111">${escapeHtml(s.name)}</strong></div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Admission No</span><span style="color:#111">${escapeHtml(s.admno)}</span></div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Father Name</span><span style="color:#111">${escapeHtml(s.father || '–')}</span></div>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Date</span><span style="color:#111">${escapeHtml(payDate)}</span></div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Academic Session</span><span style="color:#111">${escapeHtml(paymentRecord?.session || settings.currentSession || '2026–27')}</span></div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Class &amp; Section</span><span style="color:#111">${escapeHtml(clL(s.cls))} (Sec ${escapeHtml(s.section || 'A')})</span></div>
          <div style="display:flex;justify-content:space-between;padding:2.5px 0;border-bottom:1px solid #e8e8e8"><span style="color:#555">Payment Mode</span><strong style="color:#111">${escapeHtml(payMode)}</strong></div>
        </div>
      </div>

      ${badgeText ? `
      <div style="border:1px solid #ccc;background:#fafafa;border-radius:4px;padding:6px 10px;margin:8px 0;font-size:11px;color:#222;line-height:1.4">
        <strong>Receipt Note:</strong> ${escapeHtml(receiptDesc)}
      </div>` : ''}

      <table style="width:100%;border-collapse:collapse;margin:10px 0;table-layout:fixed;box-sizing:border-box">
        <thead>
          <tr style="background:#f2f2f2">
            <th style="width:5%;border:1px solid #ccc;padding:5px 6px;text-align:center;font-size:10.5px;font-weight:700;color:#111">#</th>
            <th style="width:18%;border:1px solid #ccc;padding:5px 6px;text-align:left;font-size:10.5px;font-weight:700;color:#111">Billing Period</th>
            <th style="width:24%;border:1px solid #ccc;padding:5px 6px;text-align:left;font-size:10.5px;font-weight:700;color:#111">Category</th>
            <th style="width:13%;border:1px solid #ccc;padding:5px 6px;text-align:right;font-size:10.5px;font-weight:700;color:#111">Original Fee</th>
            <th style="width:11%;border:1px solid #ccc;padding:5px 6px;text-align:right;font-size:10.5px;font-weight:700;color:#111">Discount</th>
            <th style="width:15%;border:1px solid #ccc;padding:5px 6px;text-align:right;font-size:10.5px;font-weight:700;color:#111">Amount Paid</th>
            <th style="width:14%;border:1px solid #ccc;padding:5px 6px;text-align:right;font-size:10.5px;font-weight:700;color:#111">Balance Due</th>
          </tr>
        </thead>
        <tbody>
          ${displayItems.length > 0 ? displayItems.map((it, idx) => `
            <tr>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:center;font-size:11px">${idx + 1}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:left;font-size:11px;word-break:break-word">${escapeHtml(it.period)}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:left;font-size:11px;word-break:break-word"><strong>${escapeHtml(it.type)}</strong>${it.discount > 0 && it.discountReason ? `<div style="font-size:9.5px;color:#555;font-weight:normal;margin-top:1px">Reason: ${escapeHtml(it.discountReason)}</div>` : ''}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px">₹${(it.baseAmount || it.amount).toLocaleString('en-IN')}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px">${it.discount > 0 ? `-₹${it.discount.toLocaleString('en-IN')}` : '–'}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px;font-weight:700">₹${(it.paidAmount !== undefined ? it.paidAmount : it.amount).toLocaleString('en-IN')}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px;color:${it.remainingDue > 0 ? '#111' : '#666'};font-weight:${it.remainingDue > 0 ? '700' : 'normal'}">${it.remainingDue > 0 ? `₹${it.remainingDue.toLocaleString('en-IN')}` : '₹0'}</td>
            </tr>`).join('') : `
            <tr>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:center;font-size:11px">1</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:left;font-size:11px">${escapeHtml(paymentRecord?.period || '–')}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:left;font-size:11px"><strong>${escapeHtml(paymentRecord?.category || 'School Fee')}</strong></td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px">₹${grandTotal.toLocaleString('en-IN')}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px">–</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px;font-weight:700">₹${grandTotal.toLocaleString('en-IN')}</td>
              <td style="border:1px solid #ddd;padding:5px 6px;text-align:right;font-size:11px">₹0</td>
            </tr>`}
        </tbody>
      </table>

      <div style="margin-top:8px;display:flex;justify-content:flex-end">
        <div style="width:260px;font-size:11.5px">
          ${paymentRecord?.lateFee > 0 ? `<div style="display:flex;justify-content:space-between;padding:2px 0;color:#222"><span>Late Fee</span><span>+₹${paymentRecord.lateFee.toLocaleString('en-IN')}</span></div>` : ''}
          ${paymentRecord?.discountAmt > 0 ? `<div style="display:flex;justify-content:space-between;padding:2px 0;color:#222"><span>Total Discount ${paymentRecord.discountReason ? `(${escapeHtml(paymentRecord.discountReason)})` : ''}</span><span>-₹${paymentRecord.discountAmt.toLocaleString('en-IN')}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:13.5px;border-top:1.5px solid #222;border-bottom:1.5px solid #222;padding:4px 0;margin-top:2px;color:#111">
            <span>Grand Total Paid</span>
            <span style="${isVoid ? 'text-decoration:line-through;color:#777' : 'color:#111'}">₹${grandTotal.toLocaleString('en-IN')}</span>
          </div>
        </div>
      </div>

      <div style="margin-top:8px;font-size:11px;color:#222;border-top:1px solid #e8e8e8;padding-top:6px">
        <strong>Amount in Words:</strong> ${escapeHtml(inWords)}
      </div>

      <div style="margin-top:18px;display:flex;justify-content:space-between;align-items:flex-end;border-top:1px solid #ccc;padding-top:8px;font-size:10px;color:#555">
        <div>
          <div>Computer Generated Receipt</div>
          <div style="margin-top:2px;color:#222">Authorized Signatory: <strong>${escapeHtml(settings.principalName || 'Tanmay Soni')}</strong></div>
        </div>
        <div style="text-align:center;min-width:130px">
          <div style="height:28px;border-bottom:1px solid #333;margin-bottom:3px"></div>
          <div style="font-size:9.5px;color:#222;font-weight:600">Principal / Authorized Signature</div>
        </div>
      </div>
    </div>`;
}

function printReceiptByNumber(receiptNo, format = 'a4') {
  if (!receiptNo || receiptNo === '–') {
    toast('No valid receipt number to print!', 'warning');
    return;
  }
  const settings = DB.settings || {};
  let matchingItems = [];
  let studentObj = null;
  let paymentRecord = (DB.payments || []).find(p => p.receiptNo === receiptNo);

  if (paymentRecord && Array.isArray(paymentRecord.items) && paymentRecord.items.length > 0) {
    matchingItems = paymentRecord.items.map(it => ({
      month: it.month,
      year: it.year,
      type: it.type,
      amount: Number(it.paidAmount !== undefined ? it.paidAmount : it.baseAmount) || 0,
      baseAmount: Number(it.baseAmount) || 0,
      discount: Number(it.discount) || 0,
      discountReason: it.discountReason || paymentRecord.discountReason || '',
      session: it.session || paymentRecord.session || '',
      paidAmount: Number(it.paidAmount !== undefined ? it.paidAmount : it.baseAmount) || 0,
      remainingDue: Number(it.remainingDue) || 0,
      period: it.period || (it.month ? `${it.month} ${it.year}` : '–'),
      date: paymentRecord.date,
      mode: paymentRecord.mode || 'Cash'
    }));
  } else {
    Object.entries(DB.fees || {}).forEach(([k, arr]) => {
      if (!Array.isArray(arr)) return;
      const parts = k.split('_');
      const sid = parseInt(parts[0]), mo = parts[1], yr = parts[2];
      arr.forEach(f => {
        if (f.receiptNo === receiptNo) {
          const baseAmt = Number(f.amount) || 0;
          const disc = Number(f.discount) || 0;
          const paid = (f.partialPaid !== undefined && f.partialPaid !== null)
            ? Number(f.partialPaid)
            : (f.paid ? Math.max(0, baseAmt - disc) : 0);
          const rem = (f.partialRemaining !== undefined && f.partialRemaining !== null)
            ? Number(f.partialRemaining)
            : (f.paid ? 0 : Math.max(0, baseAmt - disc - paid));
          matchingItems.push({
            month: mo,
            year: yr,
            type: f.type,
            amount: paid,
            baseAmount: baseAmt,
            discount: disc,
            discountReason: f.discountReason || '',
            session: f.session || '',
            paidAmount: paid,
            remainingDue: rem,
            period: `${mo} ${yr}`,
            date: f.date,
            mode: f.mode || 'Cash'
          });
          if (!studentObj) studentObj = (DB.students || []).find(s => s.id === sid);
        }
      });
    });
  }

  if (!studentObj && paymentRecord) {
    studentObj = (DB.students || []).find(s => s.id === paymentRecord.studentId || s.admno === paymentRecord.admno);
  }
  if (!studentObj && curFSid) {
    studentObj = (DB.students || []).find(s => s.id === curFSid);
  }

  const s = studentObj || { name: 'Student', admno: '–', cls: '–', section: 'A', father: '–' };
  const payDate = paymentRecord?.date || matchingItems[0]?.date || new Date().toISOString().split('T')[0];
  const payMode = paymentRecord?.mode || matchingItems[0]?.mode || 'Cash';
  const grandTotal = paymentRecord ? Number(paymentRecord.amount) : matchingItems.reduce((a, it) => a + it.amount, 0);
  const isVoid = paymentRecord?.reversed === true;
  const inWords = numberToWordsINR(grandTotal);

  // Determine badge and banner
  let badgeText = '';

  if (isVoid) {
    badgeText = 'VOID / CANCELLED';
  } else if (paymentRecord?.paymentStatus === 'PARTIAL PAYMENT' || (paymentRecord?.totalRemainingDue > 0)) {
    badgeText = 'PARTIAL PAYMENT';
  } else if (paymentRecord?.paymentStatus === 'FEE WAIVED' || (grandTotal === 0 && paymentRecord?.discountAmt > 0)) {
    badgeText = 'FEE WAIVED';
  }

  const receiptDesc = paymentRecord?.receiptDescription || (
    isVoid ? `This receipt was voided on ${paymentRecord?.voidDate || ''}. Reason: ${paymentRecord?.voidReason || ''}` :
    (badgeText === 'PARTIAL PAYMENT' ? `Partial payment received. Remaining amount due: ₹${(paymentRecord?.totalRemainingDue || 0).toLocaleString('en-IN')}.` :
    (badgeText === 'FEE WAIVED' ? 'Fee completely waived via authorized discount. Remaining amount due: ₹0.' :
    'Full payment received. Remaining amount due: ₹0.'))
  );

  const logoHtml = settings.schoolLogo
    ? `<img src="${settings.schoolLogo}" style="width:55px;height:55px;border-radius:50%;object-fit:cover;margin-bottom:4px" onerror="this.style.display='none'">`
    : '';

  const displayItems = groupReceiptItems(matchingItems);
  let html = '';

  if (format === 'thermal') {
    // 80mm POS Thermal Slip Layout
    html = `<!DOCTYPE html><html><head><title>Thermal Receipt - ${receiptNo}</title>
    <style>
      @page { size: 80mm auto; margin: 2mm; }
      *, *::before, *::after { box-sizing: border-box; }
      body { width: 76mm; margin: 0 auto; font-family: monospace, Arial, sans-serif; font-size: 11px; color: #000; padding: 4px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .tc { text-align: center; }
      .dash { border-bottom: 1px dashed #000; margin: 4px 0; }
      .row { display: flex; justify-content: space-between; padding: 2px 0; }
      .bold { font-weight: bold; }
    </style></head><body>
      <div class="tc">
        ${logoHtml}
        <div style="font-weight:bold;font-size:13px">${settings.schoolName || 'School Management System'}</div>
        <div style="font-size:10px">${settings.schoolAddr || ''} | Tel: ${settings.schoolPhone || ''}</div>
        <div class="dash"></div>
        <div style="font-weight:bold;font-size:11px">${isVoid ? '*** VOID / CANCELLED RECEIPT ***' : 'OFFICIAL FEE RECEIPT'}</div>
        ${badgeText ? `<div style="font-weight:bold;font-size:10.5px;margin-top:2px">[ ${badgeText} ]</div>` : ''}
        ${isVoid ? `<div style="font-size:9.5px;color:#c00">Reason: ${paymentRecord?.voidReason || ''} (${paymentRecord?.voidDate || ''})</div>` : ''}
      </div>
      <div class="dash"></div>
      <div class="row"><span>Receipt #:</span><span class="bold">${receiptNo}</span></div>
      <div class="row"><span>Date:</span><span>${payDate}</span></div>
      <div class="row"><span>Student:</span><span class="bold">${s.name}</span></div>
      <div class="row"><span>Adm No:</span><span>${s.admno}</span></div>
      <div class="row"><span>Class:</span><span>${clL(s.cls)} (Sec ${s.section || 'A'})</span></div>
      <div class="row"><span>Payment Mode:</span><span>${payMode}</span></div>
      ${badgeText ? `
      <div class="dash"></div>
      <div style="font-size:10px;padding:3px 0;line-height:1.3"><strong>Note:</strong> ${receiptDesc}</div>` : ''}
      <div class="dash"></div>
      <div class="bold" style="margin-bottom:2px">ITEMIZED PARTICULARS:</div>
      ${displayItems.map(it => `
        <div class="row" style="font-size:10.5px">
          <span>${it.type} (${it.period})</span>
          <span>₹${(it.paidAmount !== undefined ? it.paidAmount : it.amount).toLocaleString('en-IN')}</span>
        </div>
        ${it.discount > 0 || it.remainingDue > 0 ? `
          <div style="display:flex;justify-content:space-between;font-size:9.5px;color:#444;padding-left:6px">
            <span>Orig: ₹${it.baseAmount} ${it.discount > 0 ? `| Disc: ₹${it.discount}${it.discountReason ? ` (${it.discountReason})` : ''}` : ''}</span>
            <span style="font-weight:${it.remainingDue > 0 ? 'bold' : 'normal'}">Due: ₹${it.remainingDue}</span>
          </div>` : ''}
      `).join('')}
      ${paymentRecord?.discountAmt > 0 ? `<div class="row"><span>Total Discount ${paymentRecord.discountReason ? `(${paymentRecord.discountReason})` : ''}:</span><span>-₹${paymentRecord.discountAmt}</span></div>` : ''}
      ${paymentRecord?.lateFee > 0 ? `<div class="row"><span>Late Fee:</span><span>+₹${paymentRecord.lateFee}</span></div>` : ''}
      <div class="dash"></div>
      <div class="row bold" style="font-size:13px">
        <span>TOTAL PAID:</span>
        <span>₹${grandTotal.toLocaleString('en-IN')}</span>
      </div>
      <div class="dash"></div>
      <div class="tc" style="font-size:9.5px;margin-top:6px">
        ${inWords}<br>
        Auth Signatory: ${settings.principalName || 'Tanmay Soni'}<br>
        Principal Signature: ____________<br>
        Thank you!
      </div>
    </body></html>`;
  } else {
    // Formal A4 Printable School Receipt Layout
    html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Receipt - ${escapeHtml(receiptNo)}</title>
    <style>
      @page { size: A4 portrait; margin: 10mm; }
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: Arial, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif; font-size: 12px; color: #111; background: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .rc-box { width: 100%; max-width: 680px; margin: 0 auto; border: 1.5px solid ${isVoid ? '#555' : '#222'}; border-radius: 4px; padding: 18px 20px; position: relative; background: #fff; box-sizing: border-box; page-break-inside: avoid; break-inside: avoid; }
      .hdr { text-align: center; border-bottom: 1.5px solid #222; padding-bottom: 10px; margin-bottom: 12px; }
      .grid2 { display: grid; grid-template-columns: 1fr 1fr; column-gap: 16px; row-gap: 2px; margin-bottom: 10px; }
      .rw { display: flex; justify-content: space-between; align-items: baseline; padding: 3px 0; border-bottom: 1px solid #e8e8e8; font-size: 11.5px; }
      .rw .lbl { color: #555; }
      .rw .val { color: #111; font-weight: 600; text-align: right; word-break: break-word; max-width: 60%; }
      table { width: 100%; border-collapse: collapse; margin-top: 10px; table-layout: fixed; box-sizing: border-box; }
      th { background: #f2f2f2; border: 1px solid #ccc; padding: 6px 8px; font-size: 11px; font-weight: 700; color: #111; vertical-align: middle; box-sizing: border-box; }
      td { border: 1px solid #ddd; padding: 6px 8px; font-size: 11.5px; color: #222; vertical-align: top; word-wrap: break-word; overflow-wrap: break-word; word-break: break-word; box-sizing: border-box; }
    </style></head><body>
      <div class="rc-box">
        ${isVoid ? `<div style="border:1.5px solid #222;background:#fbfbfb;border-radius:4px;padding:6px 10px;text-align:center;font-weight:700;font-size:12px;margin-bottom:10px;color:#111">
          *** THIS RECEIPT HAS BEEN VOIDED / CANCELLED ***<br>
          <span style="font-size:10.5px;font-weight:normal;color:#444">Cancellation Date: ${escapeHtml(paymentRecord.voidDate || '–')} | Reason: ${escapeHtml(paymentRecord.voidReason || '–')}</span>
        </div>` : ''}

        <div class="hdr">
          ${logoHtml}
          <div style="font-weight:700;font-size:18px;color:#111;letter-spacing:0.3px">${escapeHtml(settings.schoolName || 'School Management System')}</div>
          <div style="font-size:11px;color:#555;margin-top:2px">${escapeHtml(settings.schoolAddr || '')}${settings.schoolPhone ? ` | Contact: ${escapeHtml(settings.schoolPhone)}` : ''}</div>
          <div style="margin-top:8px;display:flex;justify-content:center;gap:8px;align-items:center">
            <span style="display:inline-block;padding:2px 12px;border:1px solid #333;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#111;border-radius:3px">OFFICIAL FEE RECEIPT</span>
            ${badgeText ? `<span style="display:inline-block;padding:2px 10px;border:1px solid #555;font-size:10.5px;font-weight:700;letter-spacing:0.5px;color:#222;border-radius:3px;text-transform:uppercase">${escapeHtml(badgeText)}</span>` : ''}
          </div>
        </div>

        <div class="grid2">
          <div>
            <div class="rw"><span class="lbl">Receipt Number</span><strong class="val">${escapeHtml(receiptNo)}</strong></div>
            <div class="rw"><span class="lbl">Student Name</span><strong class="val">${escapeHtml(s.name)}</strong></div>
            <div class="rw"><span class="lbl">Admission No</span><span class="val">${escapeHtml(s.admno)}</span></div>
            <div class="rw"><span class="lbl">Father Name</span><span class="val">${escapeHtml(s.father || '–')}</span></div>
          </div>
          <div>
            <div class="rw"><span class="lbl">Date</span><span class="val">${escapeHtml(payDate)}</span></div>
            <div class="rw"><span class="lbl">Academic Session</span><span class="val">${escapeHtml(paymentRecord?.session || settings.currentSession || '2026–27')}</span></div>
            <div class="rw"><span class="lbl">Class &amp; Section</span><span class="val">${escapeHtml(clL(s.cls))} (Sec ${escapeHtml(s.section || 'A')})</span></div>
            <div class="rw"><span class="lbl">Payment Mode</span><strong class="val">${escapeHtml(payMode)}</strong></div>
          </div>
        </div>

        ${badgeText ? `
        <div style="border:1px solid #ccc;background:#fafafa;border-radius:4px;padding:6px 10px;margin:8px 0;font-size:11px;color:#222;line-height:1.4">
          <strong>Receipt Note:</strong> ${escapeHtml(receiptDesc)}
        </div>` : ''}

        <table>
          <thead>
            <tr>
              <th style="width:5%;text-align:center">#</th>
              <th style="width:18%;text-align:left">Billing Period</th>
              <th style="width:24%;text-align:left">Category</th>
              <th style="width:13%;text-align:right">Original Fee</th>
              <th style="width:11%;text-align:right">Discount</th>
              <th style="width:15%;text-align:right">Amount Paid</th>
              <th style="width:14%;text-align:right">Balance Due</th>
            </tr>
          </thead>
          <tbody>
            ${displayItems.length > 0 ? displayItems.map((it, idx) => `
              <tr>
                <td style="text-align:center">${idx + 1}</td>
                <td>${escapeHtml(it.period)}</td>
                <td><strong>${escapeHtml(it.type)}</strong>${it.discount > 0 && it.discountReason ? `<div style="font-size:10px;color:#555;font-weight:normal;margin-top:2px">Reason: ${escapeHtml(it.discountReason)}</div>` : ''}</td>
                <td style="text-align:right">₹${(it.baseAmount || it.amount).toLocaleString('en-IN')}</td>
                <td style="text-align:right">${it.discount > 0 ? `-₹${it.discount.toLocaleString('en-IN')}` : '–'}</td>
                <td style="text-align:right;font-weight:700">₹${(it.paidAmount !== undefined ? it.paidAmount : it.amount).toLocaleString('en-IN')}</td>
                <td style="text-align:right;color:${it.remainingDue > 0 ? '#111' : '#666'};font-weight:${it.remainingDue > 0 ? '700' : 'normal'}">${it.remainingDue > 0 ? `₹${it.remainingDue.toLocaleString('en-IN')}` : '₹0'}</td>
              </tr>`).join('') : `
              <tr>
                <td style="text-align:center">1</td>
                <td>${escapeHtml(paymentRecord?.period || '–')}</td>
                <td><strong>${escapeHtml(paymentRecord?.category || 'School Fee')}</strong></td>
                <td style="text-align:right">₹${grandTotal.toLocaleString('en-IN')}</td>
                <td style="text-align:right">–</td>
                <td style="text-align:right;font-weight:700">₹${grandTotal.toLocaleString('en-IN')}</td>
                <td style="text-align:right">₹0</td>
              </tr>`}
          </tbody>
        </table>

        <div style="margin-top:10px;display:flex;justify-content:flex-end">
          <div style="width:280px;font-size:11.5px">
            ${paymentRecord?.lateFee > 0 ? `<div style="display:flex;justify-content:space-between;padding:2px 0;color:#222"><span>Late Fee</span><span>+₹${paymentRecord.lateFee.toLocaleString('en-IN')}</span></div>` : ''}
            ${paymentRecord?.discountAmt > 0 ? `<div style="display:flex;justify-content:space-between;padding:2px 0;color:#222"><span>Total Discount ${paymentRecord.discountReason ? `(${escapeHtml(paymentRecord.discountReason)})` : ''}</span><span>-₹${paymentRecord.discountAmt.toLocaleString('en-IN')}</span></div>` : ''}
            <div style="display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:13.5px;border-top:1.5px solid #222;border-bottom:1.5px solid #222;padding:5px 0;margin-top:3px;color:#111">
              <span>Grand Total Paid</span>
              <span style="${isVoid ? 'text-decoration:line-through;color:#777' : 'color:#111'}">₹${grandTotal.toLocaleString('en-IN')}</span>
            </div>
          </div>
        </div>

        <div style="margin-top:8px;font-size:11px;color:#222;border-top:1px solid #e8e8e8;padding-top:6px">
          <strong>Amount in Words:</strong> ${escapeHtml(inWords)}
        </div>

        <div style="margin-top:22px;display:flex;justify-content:space-between;align-items:flex-end;border-top:1px solid #ccc;padding-top:10px;font-size:10.5px;color:#555">
          <div>
            <div style="font-size:10px;color:#666">Computer Generated Receipt</div>
            <div style="margin-top:2px;color:#222">Authorized Signatory: <strong>${escapeHtml(settings.principalName || 'Tanmay Soni')}</strong></div>
          </div>
          <div style="text-align:center;min-width:140px">
            <div style="height:32px;border-bottom:1px solid #333;margin-bottom:4px"></div>
            <div style="font-size:10px;color:#222;font-weight:600">Principal / Authorized Signature</div>
          </div>
        </div>
      </div>
    </body></html>`;
  }

  if (isEl) window.electronAPI.printContent(html);
  else { const w = window.open('','_blank'); w.document.write(html); w.document.close(); }
}

function printStoredReceipt(key, idx) {
  const arr = DB.fees[key];
  if (!arr || !arr[idx]) return;
  const f = arr[idx];
  if (f.receiptNo && f.receiptNo !== '–') {
    printReceiptByNumber(f.receiptNo, 'a4');
  }
}

// Per-Student Fee Setup Modal
function openFeeSetup(studentId = null) {
  const sid = studentId || curFSid;
  if (!sid) {
    toast('Please select a student first', 'warning');
    return;
  }
  const s = DB.students.find(x => x.id === sid);
  if (!s) return;
  curFSid = s.id;
  const cfg = getStudentFeeConfig(s.id);
  const c = s.cls;
  const struct = (DB.feeStructures && DB.feeStructures[c]) ? DB.feeStructures[c] : { tuition: 400, transport: 300, admission: 500, examFee: 200 };

  const curTuition = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
    ? Number(cfg.customTuition) : struct.tuition;
  const curTransport = (cfg.customTransport !== null && cfg.customTransport !== undefined && cfg.customTransport !== '' && !isNaN(Number(cfg.customTransport)))
    ? Number(cfg.customTransport) : (struct.transport || 300);
  const curExam = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
    ? Number(cfg.examFee) : (struct.examFee || 200);
  const curAdmission = (cfg.customAdmission !== null && cfg.customAdmission !== undefined && cfg.customAdmission !== '' && !isNaN(Number(cfg.customAdmission)))
    ? Number(cfg.customAdmission) : (struct.admission || 500);

  document.getElementById('feeSetupBody').innerHTML = `
    <div style="background:var(--bg);border-radius:8px;padding:10px 14px;margin-bottom:12px">
      <div style="font-weight:700;font-size:13.5px">${s.name} (Adm: ${s.admno})</div>
      <div style="font-size:11.5px;color:var(--txt2)">${clL(s.cls)} (Sec ${s.section || 'A'}) | Father: ${s.father}</div>
    </div>

    <!-- School Fee -->
    <div class="fee-toggle">
      <div class="fee-toggle-left">
        <div class="fee-toggle-name">School Fee</div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:2px">
          <span style="font-size:11.5px;color:var(--txt2)">₹</span>
          <input type="number" id="fs_val_tuition" value="${curTuition}" style="width:90px;padding:3px 6px;font-size:12px;border:1px solid var(--bdr);border-radius:4px">
          <span style="font-size:11px;color:var(--txt2)">/ month (Default: ₹${struct.tuition})</span>
        </div>
      </div>
      <label class="switch"><input type="checkbox" id="tog_tuition" ${cfg.tuition !== false ? 'checked' : ''}><span class="slider"></span></label>
    </div>


    <!-- Exam Fee -->
    <div class="fee-toggle">
      <div class="fee-toggle-left">
        <div class="fee-toggle-name">Exam Fee (Sep, Dec, Mar)</div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:2px">
          <span style="font-size:11.5px;color:var(--txt2)">₹</span>
          <input type="number" id="fs_val_exam" value="${curExam}" style="width:90px;padding:3px 6px;font-size:12px;border:1px solid var(--bdr);border-radius:4px">
          <span style="font-size:11px;color:var(--txt2)">per exam term (Default: ₹200)</span>
        </div>
      </div>
      <label class="switch"><input type="checkbox" id="tog_exam" ${cfg.examEnabled !== false ? 'checked' : ''}><span class="slider"></span></label>
    </div>

    <!-- Admission Fee -->
    <div class="fee-toggle">
      <div class="fee-toggle-left">
        <div class="fee-toggle-name">Admission Fee (Once per session)</div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:2px">
          <span style="font-size:11.5px;color:var(--txt2)">₹</span>
          <input type="number" id="fs_val_admission" value="${curAdmission}" style="width:90px;padding:3px 6px;font-size:12px;border:1px solid var(--bdr);border-radius:4px">
          <span style="font-size:11px;color:var(--txt2)">(Default: ₹${struct.admission})</span>
        </div>
      </div>
      <label class="switch"><input type="checkbox" id="tog_admission" ${cfg.admission !== false ? 'checked' : ''}><span class="slider"></span></label>
    </div>

    <!-- Previous Session Arrears & Advance Credit -->
    <div class="g2" style="gap:10px;margin-top:10px">
      <div style="background:var(--bg);border-radius:8px;padding:10px;border:1px solid var(--bdr)">
        <label style="font-size:11px;font-weight:700;color:#d35400">Previous Session Arrears (₹)</label>
        <input type="number" id="fs_val_arrears" value="${cfg.previousArrears || 0}" style="width:100%;padding:4px 8px;font-size:12.5px;margin-top:3px;border:1px solid var(--bdr);border-radius:4px">
      </div>
      <div style="background:var(--bg);border-radius:8px;padding:10px;border:1px solid var(--bdr)">
        <label style="font-size:11px;font-weight:700;color:var(--grn)">Running Advance Credit Balance (₹)</label>
        <input type="number" id="fs_val_advance" value="${cfg.advanceBalance || 0}" style="width:100%;padding:4px 8px;font-size:12.5px;margin-top:3px;border:1px solid var(--bdr);border-radius:4px">
      </div>
    </div>`;

  document.getElementById('oe_d').value = '';
  document.getElementById('oe_a').value = '';
  openM('feeSetupM');
}

function addCustomFee() {
  const d = document.getElementById('oe_d').value.trim();
  const a = parseFloat(document.getElementById('oe_a').value);
  if (!d || isNaN(a) || a <= 0) {
    toast('Enter a valid charge description and positive amount', 'error');
    return;
  }
  const key = feK();
  if (!DB.fees[key]) {
    const s = DB.students.find(x => x.id === curFSid);
    initFeeLedger(s);
  }
  DB.fees[key].push({ type: d, amount: a, paid: false, date: '', receiptNo: '', enabled: true });
  saveDB(true);
  closeM('feeSetupM');
  renderFeD();
  logActivity('Custom Charge Added', `Added custom charge "${d}" of ₹${a} for student ID ${curFSid}`);
  toast(`Custom charge "${d}" added!`);
}

function saveFeeSetup() {
  if (!curFSid) return;
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;
  const cfg = getStudentFeeConfig(s.id);
  const tVal = parseFloat(document.getElementById('fs_val_tuition')?.value);
  const exVal = parseFloat(document.getElementById('fs_val_exam')?.value);
  const adVal = parseFloat(document.getElementById('fs_val_admission')?.value);
  const arrVal = parseFloat(document.getElementById('fs_val_arrears')?.value);
  const advVal = parseFloat(document.getElementById('fs_val_advance')?.value);

  cfg.customTuition = !isNaN(tVal) ? tVal : null;
  cfg.tuition = document.getElementById('tog_tuition')?.checked ?? true;

  const trEl = document.getElementById('fs_val_transport');
  if (trEl) {
    const trVal = parseFloat(trEl.value);
    cfg.customTransport = !isNaN(trVal) ? trVal : null;
  }
  const togTrEl = document.getElementById('tog_transport');
  if (togTrEl) {
    cfg.transportEnabled = togTrEl.checked;
    cfg.transport = cfg.transportEnabled;
  }

  cfg.examEnabled = document.getElementById('tog_exam')?.checked ?? true;
  cfg.examFee = !isNaN(exVal) ? exVal : 200;

  cfg.admission = document.getElementById('tog_admission')?.checked ?? true;
  cfg.customAdmission = !isNaN(adVal) ? adVal : null;

  cfg.previousArrears = !isNaN(arrVal) ? Math.max(0, arrVal) : 0;
  cfg.advanceBalance = !isNaN(advVal) ? Math.max(0, advVal) : 0;

  // Re-synchronize current selected month fees while preserving paid items
  const mo = document.getElementById('fe_mo')?.value || 'April';
  const yr = document.getElementById('fe_yr')?.value || '2026';
  const key = `${s.id}_${mo}_${yr}`;

  const existing = DB.fees[key] || [];
  const paidFees = existing.filter(f => f.paid);
  const customFees = existing.filter(f => !['School Fee', 'Tuition Fee', 'Van Fee', 'Transport Fee', 'Admission Fee', 'Exam Fee'].includes(f.type));

  if (isPeriodValidForStudent(s, mo, yr) || paidFees.length > 0 || customFees.length > 0) {
    const effective = getEffectiveFeesForStudent(s, mo, yr).filter(f => f.enabled);
    const rebuiltEffective = effective.map(eff => {
      const already = paidFees.find(p => p.type === eff.type);
      if (already) return already;
      return { type: eff.type, amount: eff.amount, paid: false, date: '', receiptNo: '', enabled: true };
    });

    DB.fees[key] = [...rebuiltEffective, ...customFees];
  } else if (DB.fees[key]) {
    delete DB.fees[key];
  }

  saveDB(true);
  closeM('feeSetupM');
  renderFeD();
  logActivity('Fee Setup Updated', `Updated fee setup for ${s.name} (Adm: ${s.admno}): School=₹${tVal}, Exam=₹${exVal}`);
  toast('Fee settings saved successfully!');
}

// ============================================================
// 6B. LIVE ACADEMIC SESSION MONTH-WISE SUMMARY & COMBINED PAYMENT
// ============================================================

function onSummaryMonthSelect(val) {
  curSummaryMonthKey = val;
  renderMonthWiseSummary();
  // Automatically collapse the expanded monthly summary after month selection
  toggleMonthSummary(false);
}

function renderMonthWiseSummary() {
  const tb = document.getElementById('monthWiseSummaryTb');
  if (!tb) return;

  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(curSess);
  const curSessLbl = document.getElementById('sumSessionLbl');
  if (curSessLbl) curSessLbl.textContent = 'Session ' + curSess;

  const today = new Date();
  const calMoName = SYS_MONTHS[today.getMonth()];
  const calYear = today.getFullYear();
  const curBdg = document.getElementById('sumCurMonthBdg');
  if (curBdg) curBdg.textContent = `Live Current: ${calMoName} ${calYear}`;

  // Populate dynamic month options in the #sumMonthSel dropdown if empty or session changed
  const sumMonthSel = document.getElementById('sumMonthSel');
  if (sumMonthSel) {
    const existingOptions = Array.from(sumMonthSel.options || []).map(o => o.value);
    const sessionMonthKeys = MONTHS_LIST.map((mo, idx) => `${mo}_${idx < 9 ? startY : endY}`);
    const needsRepopulate = existingOptions.length !== 12 || !sessionMonthKeys.every(k => existingOptions.includes(k));

    if (needsRepopulate) {
      sumMonthSel.innerHTML = MONTHS_LIST.map((mo, idx) => {
        const y = (idx < 9) ? startY : endY;
        return `<option value="${mo}_${y}">${mo} ${y}</option>`;
      }).join('');
    }

    // Default curSummaryMonthKey if not set or invalid for current session
    const validKeys = MONTHS_LIST.map((mo, idx) => `${mo}_${idx < 9 ? startY : endY}`);
    const liveKey = `${calMoName}_${calYear}`;
    if (!curSummaryMonthKey || !validKeys.includes(curSummaryMonthKey)) {
      if (validKeys.includes(liveKey)) {
        curSummaryMonthKey = liveKey;
      } else {
        curSummaryMonthKey = validKeys[0]; // Sensible default (April startY)
      }
    }
    sumMonthSel.value = curSummaryMonthKey;
  }

  // Parse currently selected summary month and year
  let selMo = calMoName;
  let selYr = calYear;
  if (curSummaryMonthKey) {
    const parts = curSummaryMonthKey.split('_');
    selMo = parts[0];
    selYr = parseInt(parts[1]);
  }

  const activeStudents = getActiveStudents();

  // Filter months list: Show ONLY the selected month in the summary table
  const monthsToRender = MONTHS_LIST
    .map((mo, mIdx) => ({ mo, yr: (mIdx < 9) ? startY : endY, mIdx }))
    .filter(item => item.mo === selMo && item.yr === selYr);

  let rowsHtml = '';

  monthsToRender.forEach(({ mo, yr, mIdx }) => {
    const isLiveCurrent = (mo === calMoName && yr === calYear);

    // 1. Total Expected for this month
    let expected = 0;
    let collected = 0;
    let outstanding = 0;

    activeStudents.forEach(st => {
      const key = `${st.id}_${mo}_${yr}`;
      const fees = DB.fees && DB.fees[key];
      if (Array.isArray(fees) && fees.length > 0) {
        fees.forEach(f => {
          if (f.enabled === false) return;
          const amt = Number(f.amount) || 0;
          expected += amt;
          if (f.paid) collected += amt;
          else if (isFeeRecordCurrentlyDue(mo, yr, curSess)) outstanding += amt;
        });
      } else {
        // Scheduled standard monthly fees
        const struct = (DB.feeStructures && DB.feeStructures[st.cls]) ? DB.feeStructures[st.cls] : { tuition: 400, admission: 500 };
        const cfg = (DB.feeConfig && DB.feeConfig[st.id]) ? DB.feeConfig[st.id] : {};
        if (cfg.tuition !== false) expected += struct.tuition;
        // Admission fee is only expected in April (start of session) if not already paid
        if (mIdx === 0 && cfg.admission !== false) {
          const stFees = _idxFeesByStudent.get(st.id) || [];
          const admPaid = stFees.some(({ arr }) => Array.isArray(arr) && arr.some(f => f.type === 'Admission Fee' && f.paid));
          if (!admPaid) expected += struct.admission;
        }

        // Implicit due if month has arrived
        if (isFeeRecordCurrentlyDue(mo, yr, curSess)) {
          if (cfg.tuition !== false) outstanding += struct.tuition;
          if (mIdx === 0 && cfg.admission !== false) {
            const stFees = _idxFeesByStudent.get(st.id) || [];
            const admPaid = stFees.some(({ arr }) => Array.isArray(arr) && arr.some(f => f.type === 'Admission Fee' && f.paid));
            if (!admPaid) outstanding += struct.admission;
          }
        }
      }
    });

    // Also account for any advance payments or fees recorded for students who may have transferred
    Object.entries(DB.fees || {}).forEach(([k, arr]) => {
      const parts = k.split('_');
      if (parts[1] === mo && parseInt(parts[2]) === yr && Array.isArray(arr)) {
        arr.forEach(f => {
          if (f.enabled !== false && f.paid) {
            const sid = parseInt(parts[0]);
            const st = _idxStudentById.get(sid);
            const isAct = st && st.status !== 'Inactive' && st.status !== 'Left School' && st.status !== 'Alumni';
            if (!isAct) {
              collected += (Number(f.amount) || 0);
              expected += (Number(f.amount) || 0);
            }
          }
        });
      }
    });

    // Collection rate & status
    let ratePct = 0;
    let statusLabel = 'N/A';
    let statusChipClass = 'cgr';

    if (expected > 0) {
      ratePct = Math.min(100, Math.round((collected / expected) * 100));
      if (ratePct >= 80) {
        statusLabel = 'Good';
        statusChipClass = 'cg';
      } else if (ratePct >= 50) {
        statusLabel = 'Average';
        statusChipClass = 'cy';
      } else {
        statusLabel = 'Needs Attention';
        statusChipClass = 'cr';
      }
    } else if (collected > 0) {
      ratePct = 100;
      statusLabel = 'Good';
      statusChipClass = 'cg';
    }

    const rowBg = 'background:#fef9e7;';

    rowsHtml += `
      <tr style="${rowBg}">
        <td style="padding:8px 12px">
          <div style="display:flex;align-items:center;gap:6px">
            <strong style="font-size:13px">${mo} ${yr}</strong>
            ${isLiveCurrent ? '<span class="chip cb2" style="font-size:10px">Live Current</span>' : ''}
            <span class="chip cy" style="font-size:10px">Selected</span>
          </div>
        </td>
        <td style="padding:8px 12px;font-weight:600">₹${expected.toLocaleString('en-IN')}</td>
        <td style="padding:8px 12px;font-weight:700;color:var(--grn)">₹${collected.toLocaleString('en-IN')}</td>
        <td style="padding:8px 12px;font-weight:700;color:${outstanding > 0 ? 'var(--red)' : 'var(--txt2)'}">₹${outstanding.toLocaleString('en-IN')}</td>
        <td style="padding:8px 12px">
          <div style="display:flex;align-items:center;gap:6px">
            <div style="flex:1;background:var(--bg);height:9px;border-radius:4px;overflow:hidden;min-width:55px">
              <div style="background:${ratePct >= 80 ? 'var(--grn)' : ratePct >= 50 ? 'var(--ylw)' : 'var(--red)'};height:100%;width:${ratePct}%"></div>
            </div>
            <span style="font-size:11.5px;font-weight:600;min-width:32px">${expected > 0 || collected > 0 ? ratePct + '%' : 'N/A'}</span>
          </div>
        </td>
        <td style="padding:8px 12px"><span class="chip ${statusChipClass}">${statusLabel}</span></td>
        <td style="padding:8px 12px">
          <button class="btn bo bsm" onclick="selectMonthForCollection('${mo}', ${yr})" title="Set fee collection form to this month">🔍 View Form</button>
        </td>
      </tr>`;
  });

  tb.innerHTML = rowsHtml;
}

function toggleMonthSummary(forceExpand = null) {
  const container = document.getElementById('monthSummaryContainer');
  const btn = document.getElementById('btnToggleMonthSummary');
  const icon = document.getElementById('sumToggleIcon');
  if (!container) return;

  const shouldExpand = (forceExpand !== null) ? forceExpand : (container.style.display === 'none' || container.style.display === '');
  if (shouldExpand) {
    container.style.display = 'block';
    if (btn) btn.innerHTML = '<span>✕ Hide Monthly Summary</span> <span id="sumToggleIcon">▲</span>';
  } else {
    container.style.display = 'none';
    if (btn) btn.innerHTML = '<span>👁 View Monthly Summary</span> <span id="sumToggleIcon">▼</span>';
  }
}

function selectMonthForCollection(mo, yr) {
  const mEl = document.getElementById('fe_mo');
  const yEl = document.getElementById('fe_yr');
  if (mEl) mEl.value = mo;
  if (yEl) yEl.value = yr;
  curSummaryMonthKey = `${mo}_${yr}`;

  // Keep summary synchronized and collapse the expanded table so user focuses on Fee Collection
  renderMonthWiseSummary();
  toggleMonthSummary(false);

  // Re-render fee collection form for the selected month and year
  renderFeD();

  // Smoothly focus or scroll down to the Fee Collection form controls
  const feeFormCard = document.getElementById('feesMainLayout')?.previousElementSibling || document.getElementById('fe_cl');
  if (feeFormCard && typeof feeFormCard.scrollIntoView === 'function') {
    feeFormCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // If student is not yet selected, guide the user to choose class and student
  if (!curFSid) {
    const clEl = document.getElementById('fe_cl');
    if (clEl && !clEl.value && clEl.options && clEl.options.length > 1) {
      clEl.focus?.();
    } else {
      const stEl = document.getElementById('fe_st');
      stEl?.focus?.();
    }
    toast(`Fee Collection loaded for ${mo} ${yr}. Select Class & Student to view monthly fee ledger.`, 'info');
  } else {
    const s = DB.students?.find(x => x.id === curFSid);
    const sName = s ? s.name : 'Selected student';
    toast(`Fee ledger updated for ${sName} for ${mo} ${yr}`, 'success');
  }
}

// ============================================================
// 6C. COMBINED PAYMENT (Multiple Months & Categories -> 1 Unique Receipt)
// ============================================================

function openCombinedPay(targetMonths = null, targetCategory = null) {
  if (!curFSid || curFSid === 'all') {
    toast('Please select an individual student to collect combined fee', 'info');
    return;
  }
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;

  const c = s.cls;
  const struct = (DB.feeStructures && DB.feeStructures[c]) ? DB.feeStructures[c] : { tuition: 400, transport: 300, admission: 500, examFee: 200 };
  const cfg = getStudentFeeConfig(s.id);

  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(curSess);

  const selMo = document.getElementById('fe_mo')?.value || 'April';
  const selYr = parseInt(document.getElementById('fe_yr')?.value) || startY;
  const selIdx = MONTHS_LIST.indexOf(selMo);

  // Check if admission fee already paid in active session
  const admAlreadyPaid = isAdmissionFeeAlreadyPaid(s.id, curSess);

  const schoolAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
    ? Number(cfg.customTuition) : struct.tuition;
  const examAmt = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
    ? Number(cfg.examFee) : (struct.examFee || 200);
  const admAmt = (cfg.customAdmission !== null && cfg.customAdmission !== undefined && cfg.customAdmission !== '' && !isNaN(Number(cfg.customAdmission)))
    ? Number(cfg.customAdmission) : (struct.admission || 500);

  // Check how many unpaid months and categories exist for current session
  let eligibleUnpaidMonthsCount = 0;
  let monthsHtml = '';

  MONTHS_LIST.forEach((mo, mIdx) => {
    const yr = (mIdx < 9) ? startY : endY;
    const fees = initFeeLedger(s, mo, yr);

    const tuitionFee = fees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee'));
    const isTuitionPaid = tuitionFee ? tuitionFee.paid : false;
    const schoolApplicable = cfg.tuition !== false;

    const isExamMonth = ['September', 'December', 'March'].includes(mo);
    const examFee = fees.find(f => f.type === 'Exam Fee');
    const isExamPaid = examFee ? examFee.paid : false;
    const examAlreadyPaid = isExamFeeAlreadyPaid(s.id, mo, yr);
    const examApplicable = isExamMonth && !examAlreadyPaid && (cfg.examEnabled !== false);

    const hasUnpaidSchool = schoolApplicable && !isTuitionPaid;
    const hasUnpaidExam = examApplicable && !isExamPaid;
    const allPaid = (!schoolApplicable || isTuitionPaid) && (!examApplicable || isExamPaid || examAlreadyPaid);

    if (hasUnpaidSchool || hasUnpaidExam) {
      eligibleUnpaidMonthsCount++;
    }

    const monthKey = `${mo}_${yr}`;
    let isChecked = false;
    if (targetMonths && Array.isArray(targetMonths)) {
      isChecked = targetMonths.includes(monthKey) && !allPaid;
    } else {
      // Preselect only currently due unpaid months up to selected month (inclusive)
      const isUpToSelected = (mIdx <= selIdx) && isFeeRecordCurrentlyDue(mo, yr, curSess);
      isChecked = isUpToSelected && !allPaid;
    }

    let moDuesText = [];
    if (hasUnpaidSchool) moDuesText.push(`School: ₹${schoolAmt}`);
    if (hasUnpaidExam) moDuesText.push(`Exam: ₹${examAmt}`);
    if (!moDuesText.length && (isTuitionPaid || isExamPaid || examAlreadyPaid)) moDuesText.push('Paid ✓');

    monthsHtml += `
      <label style="display:flex;align-items:center;gap:8px;padding:5px 8px;background:${allPaid ? '#fbfbfb' : '#fff'};border:1px solid ${allPaid ? '#e5e5e5' : 'var(--bdr)'};border-radius:5px;cursor:${allPaid ? 'default' : 'pointer'};margin-bottom:3px">
        <input type="checkbox" class="comb-month-chk" id="cm_${mIdx}" value="${monthKey}" ${allPaid ? 'disabled' : ''} ${isChecked ? 'checked' : ''} onchange="calcCombinedTotal()" style="width:14px;height:14px;accent-color:var(--red);flex-shrink:0">
        <div style="flex:1;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="font-weight:600;font-size:12px">${mo} ${yr}</span>
          ${isTuitionPaid ? '<span class="chip cg" style="font-size:9.5px;padding:1px 5px">✓ School Paid</span>' : ''}
          ${(isExamPaid || examAlreadyPaid) ? '<span class="chip cg" style="font-size:9.5px;padding:1px 5px">✓ Exam Paid</span>' : ''}
          ${allPaid ? '<span class="chip cgr" style="font-size:9.5px;padding:1px 5px">Fully Paid ✓</span>' : ''}
        </div>
        <div id="cm_dues_${mIdx}" style="font-size:11px;color:var(--txt2);font-weight:600;white-space:nowrap">
          ${moDuesText.join(' · ')}
        </div>
      </label>`;
  });

  const hasUnpaidAdmission = (!admAlreadyPaid && cfg.admission !== false);
  const prevArrearsList = getStudentPreviousArrearsBreakdown(s, curSess);
  const totalEligibleItems = eligibleUnpaidMonthsCount + (hasUnpaidAdmission ? 1 : 0) + prevArrearsList.length;

  // If student has NO eligible unpaid fees anywhere
  if (totalEligibleItems === 0) {
    document.getElementById('combPayB').innerHTML = `
      <div style="background:var(--gl);border:1px solid #a9dfbf;border-radius:8px;padding:16px;text-align:center;margin-bottom:12px">
        <div style="font-size:28px;margin-bottom:6px">🎉</div>
        <div style="font-weight:700;font-size:15px;color:var(--grn);margin-bottom:6px">All Applicable Fees Already Paid!</div>
        <div style="font-size:13px;color:var(--txt);line-height:1.5;max-width:540px;margin:0 auto">
          All applicable fees for <strong>${s.name}</strong> (Adm: ${s.admno}) are already fully paid for session <strong>${curSess}</strong>.
        </div>
        <div style="margin-top:12px;font-size:12px;color:var(--txt2)">
          To reprint an earlier receipt, open <strong>Student Payment History</strong> and click the <strong>🖨 A4</strong> button for the existing receipt.
        </div>
      </div>
      <div style="text-align:center;margin-top:10px">
        <button class="btn bo" onclick="closeM('combPayM')">Close</button>
      </div>`;

    const confirmBtn = document.getElementById('combPayConfirmBtn');
    if (confirmBtn) confirmBtn.style.display = 'none';
    const grandBadge = document.getElementById('combGrandTotalBadge');
    if (grandBadge) grandBadge.style.display = 'none';
    openM('combPayM');
    return;
  }

  // Restore confirm button and grand badge visibility
  const confirmBtn = document.getElementById('combPayConfirmBtn');
  if (confirmBtn) {
    confirmBtn.style.display = 'inline-flex';
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '✓ Confirm Combined Payment (1 Receipt)';
  }
  const grandBadge = document.getElementById('combGrandTotalBadge');
  if (grandBadge) grandBadge.style.display = 'block';

  const includeSchool = targetCategory ? (targetCategory === 'School Fee') : (cfg.tuition !== false);
  const includeExam = targetCategory ? (targetCategory === 'Exam Fee') : (cfg.examEnabled !== false);
  const includeAdm = targetCategory ? (targetCategory === 'Admission Fee') : (!admAlreadyPaid && cfg.admission !== false);

  // Previous arrears block (unselected by default)
  let prevArrearsHtml = '';
  if (prevArrearsList.length > 0) {
    prevArrearsHtml = `
      <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:6px;padding:6px 10px;margin-bottom:8px">
        <div style="font-size:11px;font-weight:700;color:#c2410c;margin-bottom:4px">📜 Carried-Forward Previous Session Arrears (Optional):</div>
        ${prevArrearsList.map((arrItem, idx) => {
          const isUnallocated = (arrItem.source === 'config' || arrItem.isUnallocated || (arrItem.category && arrItem.category.includes('Unallocated')) || arrItem.category === 'Previous Session Arrears' || arrItem.category === 'Previous Arrears');
          const sessLabel = arrItem.session ? `Session ${arrItem.session}` : 'Previous Session';
          const desc = isUnallocated
            ? `<strong>${sessLabel}:</strong> Unallocated Previous Session Arrears`
            : `<strong>${sessLabel}:</strong> ${arrItem.category} — ${arrItem.period}`;
          return `
          <label style="display:flex;align-items:center;gap:8px;padding:4px 6px;background:#fff;border:1px solid #fed7aa;border-radius:5px;cursor:pointer;margin-bottom:3px;font-size:11.5px">
            <input type="checkbox" class="comb-arrears-chk" id="cp_arr_${idx}" data-idx="${idx}" data-session="${arrItem.session}" data-cat="${arrItem.category}" data-rawcat="${arrItem.rawType || arrItem.category}" data-period="${arrItem.period}" data-amount="${arrItem.remainingAmount}" data-source="${arrItem.source}" onchange="calcCombinedTotal()" style="accent-color:#c2410c;width:14px;height:14px">
            <div style="flex:1">
              ${desc}
            </div>
            <div style="font-weight:700;color:#c2410c;white-space:nowrap">₹${Number(arrItem.remainingAmount).toLocaleString('en-IN')}</div>
          </label>
        `;}).join('')}
      </div>`;
  }

  const advBalance = getStudentAdvanceBalance(s.id);
  let advBalHtml = '';
  if (advBalance > 0) {
    advBalHtml = `
      <div style="background:var(--gl);border:1px solid #a9dfbf;border-radius:6px;padding:5px 8px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center">
        <div>
          <div style="font-size:10.5px;color:var(--grn);font-weight:700">Available Advance Credit: ₹${advBalance.toLocaleString('en-IN')}</div>
          <div style="font-size:9.5px;color:var(--txt2)">Auto-adjust towards this combined payment</div>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:11px;font-weight:600;cursor:pointer">
          <input type="checkbox" id="cp_use_advance" checked onchange="calcCombinedTotal()" style="width:14px;height:14px;accent-color:var(--grn)"> Apply Advance
        </label>
      </div>`;
  }

  document.getElementById('combPayB').innerHTML = `
    <!-- SECTION A: Student Information -->
    <div style="background:var(--bg);border:1px solid var(--bdr);border-radius:7px;padding:7px 12px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center">
      <div>
        <div style="font-weight:700;font-size:13px;color:var(--txt)">
          ${s.name} <span style="font-weight:500;color:var(--txt2);font-size:11.5px">(Adm: ${s.admno}${s.roll ? ' · Roll: ' + s.roll : ''})</span>
        </div>
        <div style="font-size:11px;color:var(--txt2)">
          Class: <strong>${clL(s.cls)}</strong> (${s.section || 'A'}) · Active Session: <strong>${curSess}</strong>
        </div>
      </div>
      <div style="text-align:right">
        <span class="chip cb2" style="font-size:10.5px;font-weight:600">1 Unique Master Receipt</span>
      </div>
    </div>

    <!-- SECTION B: Fee Categories -->
    <div style="background:#fff;border:1px solid var(--bdr);border-radius:7px;padding:8px 12px;margin-bottom:8px">
      <div style="font-size:11px;font-weight:700;color:var(--txt);margin-bottom:5px;display:flex;justify-content:space-between;align-items:center">
        <span>Fee Categories to Include:</span>
        <span style="font-size:9.5px;color:var(--txt2);font-weight:500">Edit rates for this payment if required</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
        <div style="background:var(--bg);padding:5px 8px;border-radius:5px;border:1px solid var(--bdr)">
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;cursor:pointer">
            <input type="checkbox" id="cp_cat_school" ${includeSchool ? 'checked' : ''} onchange="updateCombCategoryStatus()" style="accent-color:var(--red)"> School Fee
          </label>
          <div style="margin-top:3px;display:flex;align-items:center;gap:4px">
            <span style="font-size:11px;color:var(--txt2)">₹</span>
            <input type="number" id="cp_amt_school" value="${schoolAmt}" min="0" oninput="calcCombinedTotal()" style="width:100%;border:1px solid var(--bdr);border-radius:4px;padding:2px 6px;font-size:11.5px;font-weight:600">
          </div>
          <div id="cp_school_hint" style="font-size:9.5px;color:var(--txt2);margin-top:2px">Monthly Tuition (Configured: ₹${schoolAmt})</div>
        </div>

        <div style="background:var(--bg);padding:5px 8px;border-radius:5px;border:1px solid var(--bdr)">
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;cursor:pointer">
            <input type="checkbox" id="cp_cat_exam" ${includeExam ? 'checked' : ''} onchange="updateCombCategoryStatus()" style="accent-color:var(--red)"> Exam Fee
          </label>
          <div style="margin-top:3px;display:flex;align-items:center;gap:4px">
            <span style="font-size:11px;color:var(--txt2)">₹</span>
            <input type="number" id="cp_amt_exam" value="${examAmt}" min="0" oninput="calcCombinedTotal()" style="width:100%;border:1px solid var(--bdr);border-radius:4px;padding:2px 6px;font-size:11.5px;font-weight:600">
          </div>
          <div style="font-size:9.5px;color:var(--txt2);margin-top:2px">Sep, Dec, Mar</div>
        </div>

        <div style="background:var(--bg);padding:5px 8px;border-radius:5px;border:1px solid var(--bdr);${admAlreadyPaid ? 'opacity:0.65' : ''}">
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;cursor:${admAlreadyPaid ? 'default' : 'pointer'}">
            <input type="checkbox" id="cp_cat_admission" ${includeAdm ? 'checked' : ''} ${admAlreadyPaid ? 'disabled' : ''} onchange="updateCombCategoryStatus()" style="accent-color:var(--red)"> Admission Fee (1x)
          </label>
          <div style="margin-top:3px;display:flex;align-items:center;gap:4px">
            <span style="font-size:11px;color:var(--txt2)">₹</span>
            <input type="number" id="cp_amt_admission" value="${admAmt}" min="0" ${admAlreadyPaid ? 'disabled' : ''} oninput="calcCombinedTotal()" style="width:100%;border:1px solid var(--bdr);border-radius:4px;padding:2px 6px;font-size:11.5px;font-weight:600">
          </div>
          <div style="font-size:9.5px;color:${admAlreadyPaid ? 'var(--grn)' : 'var(--txt2)'};margin-top:2px;font-weight:${admAlreadyPaid ? '600' : 'normal'}">
            ${admAlreadyPaid ? '✓ Paid in Session' : 'One-time fee'}
          </div>
        </div>
      </div>
    </div>

    <!-- SECTION C: Unpaid Months Selection -->
    <div style="margin-bottom:8px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
        <div style="font-size:11px;font-weight:700;color:var(--txt)">
          Unpaid Months (${eligibleUnpaidMonthsCount} Unpaid Month(s) Available):
        </div>
        <div style="display:flex;gap:6px">
          <button type="button" class="btn bo bsm" onclick="selectAllCombMonths()" style="font-size:10.5px;padding:2px 7px">Select All Unpaid</button>
          <button type="button" class="btn bo bsm" onclick="clearAllCombMonths()" style="font-size:10.5px;padding:2px 7px">Clear All</button>
        </div>
      </div>

      ${prevArrearsHtml}

      <div style="max-height:125px;overflow-y:auto;border:1px solid var(--bdr);border-radius:6px;padding:5px 8px;background:#fff">
        ${monthsHtml}
      </div>
    </div>

    <!-- SECTION D: Payment Details & Adjustments -->
    <div style="background:var(--bg);border:1px solid var(--bdr);border-radius:7px;padding:8px 12px;margin-bottom:4px">
      <div style="font-size:11px;font-weight:700;color:var(--txt);margin-bottom:5px">
        Payment Details & Adjustments:
      </div>

      <div style="background:#fff;border:1px solid var(--bdr);border-radius:5px;padding:5px 8px;margin-bottom:6px">
        <div style="font-size:10px;font-weight:700;color:var(--txt2);margin-bottom:2px;text-transform:uppercase">Itemized Allocation Preview:</div>
        <div id="combBreakdownPreview" style="font-size:11px;color:var(--txt2);max-height:50px;overflow-y:auto">Select unpaid months above to view itemized breakdown</div>
      </div>

      <div class="g2" style="gap:8px;margin-bottom:6px">
        <div class="fg" style="margin-bottom:0">
          <label style="font-size:10.5px;font-weight:600">Late Fee (₹)</label>
          <input type="number" id="cp_late_fee" value="0" min="0" oninput="calcCombinedTotal()" style="padding:3px 7px;font-size:11.5px;background:#fff">
        </div>
        <div class="fg" style="margin-bottom:0">
          <label style="font-size:10.5px;font-weight:600">Concession / Discount</label>
          <select id="cp_disc_type" onchange="calcCombinedTotal()" style="padding:3px 7px;font-size:11.5px;background:#fff">
            <option value="none">No Discount</option>
            <option value="fixed">Fixed Amount (₹)</option>
            <option value="percent">Percentage (%)</option>
          </select>
        </div>
      </div>

      <div id="cp_disc_details" style="display:none;background:#fff;border:1px solid var(--bdr);border-radius:6px;padding:6px 8px;margin-bottom:6px">
        <div class="g2" style="gap:8px;margin-bottom:4px">
          <div class="fg" style="margin-bottom:0">
            <label style="font-size:10px;font-weight:600">Discount Value</label>
            <input type="number" id="cp_disc_val" value="0" min="0" oninput="calcCombinedTotal()" style="padding:3px 6px;font-size:11.5px">
          </div>
          <div class="fg" style="margin-bottom:0">
            <label style="font-size:10px;font-weight:600">Concession Reason *</label>
            <input type="text" id="cp_disc_reason" placeholder="e.g. Sibling Discount / Staff" style="padding:3px 6px;font-size:11.5px">
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:10.5px;font-weight:600;cursor:pointer">
          <input type="checkbox" id="cp_disc_auth" checked style="accent-color:var(--grn)">
          Principal / Admin Authorized (${DB.settings?.principalName || 'Tanmay Soni'})
        </label>
      </div>

      ${advBalHtml}

      <div class="g2" style="gap:8px;margin-bottom:6px">
        <div class="fg" style="margin-bottom:0">
          <label style="font-size:10.5px;font-weight:600">Payment Date</label>
          <input type="date" id="cp_dt" value="${new Date().toISOString().split('T')[0]}" style="padding:3px 7px;font-size:11.5px;background:#fff">
        </div>
        <div class="fg" style="margin-bottom:0">
          <label style="font-size:10.5px;font-weight:600">Payment Mode</label>
          <select id="cp_md" style="padding:3px 7px;font-size:11.5px;background:#fff">
            <option>Cash</option>
            <option>UPI</option>
            <option>Bank Transfer</option>
            <option>Cheque</option>
            <option>Other</option>
          </select>
        </div>
      </div>

      <div style="background:#fff;border:1px solid var(--bdr);border-radius:6px;padding:6px 10px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div>
            <div style="font-size:10px;font-weight:600;color:var(--txt2)">Net Payable Amount:</div>
            <div style="font-size:15px;font-weight:700;color:var(--red)" id="cp_net_payable">₹0</div>
          </div>
          <div style="text-align:right">
            <label style="font-size:10.5px;font-weight:700;display:block;margin-bottom:2px">Amount Received (₹):</label>
            <input type="number" id="cp_amt_received" value="0" min="0" oninput="calcCombinedTotal(true)" style="width:115px;padding:3px 6px;font-size:14px;font-weight:700;border:1.5px solid var(--grn);border-radius:4px;text-align:right;background:#f0fdf4">
          </div>
        </div>
        <div id="cp_feedback_banner" style="margin-top:4px;font-size:10.5px;font-weight:600;padding-top:3px;border-top:1px dashed var(--bdr)"></div>
      </div>
    </div>`;

  openM('combPayM');
  calcCombinedTotal();
}

function updateCombCategoryStatus() {
  calcCombinedTotal();
}

function selectAllCombMonths() {
  document.querySelectorAll('.comb-month-chk:not(:disabled)').forEach(el => {
    el.checked = true;
  });
  calcCombinedTotal();
}

function clearAllCombMonths() {
  document.querySelectorAll('.comb-month-chk:not(:disabled)').forEach(el => {
    el.checked = false;
  });
  document.querySelectorAll('.comb-arrears-chk').forEach(el => {
    el.checked = false;
  });
  calcCombinedTotal();
}

function calcCombinedTotal(manualReceived = false) {
  if (!curFSid || curFSid === 'all') return;
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;

  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY, endY] = parseSessionYears(curSess);

  const incSchool = document.getElementById('cp_cat_school')?.checked || false;
  const incExam = document.getElementById('cp_cat_exam')?.checked || false;
  const incAdm = document.getElementById('cp_cat_admission')?.checked || false;

  const schoolAmt = Math.max(0, parseFloat(document.getElementById('cp_amt_school')?.value) || 0);
  const examAmt = Math.max(0, parseFloat(document.getElementById('cp_amt_exam')?.value) || 0);
  const admAmt = Math.max(0, parseFloat(document.getElementById('cp_amt_admission')?.value) || 0);

  // Update School Fee rate hint if edited
  const hintEl = document.getElementById('cp_school_hint');
  const origCfg = getStudentFeeConfig(s.id);
  const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { tuition: 400 };
  const origSchool = (origCfg.customTuition !== null && origCfg.customTuition !== undefined && origCfg.customTuition !== '' && !isNaN(Number(origCfg.customTuition)))
    ? Number(origCfg.customTuition) : struct.tuition;
  if (hintEl) {
    if (schoolAmt !== origSchool) {
      hintEl.innerHTML = `<span style="color:var(--blu);font-weight:700">Custom payment rate</span> (Configured: ₹${origSchool})`;
    } else {
      hintEl.textContent = `Monthly Tuition (Configured: ₹${origSchool})`;
    }
  }

  // Update dynamic dues text on each month row in Section C
  MONTHS_LIST.forEach((mo, mIdx) => {
    const yr = (mIdx < 9) ? startY : endY;
    const duesEl = document.getElementById(`cm_dues_${mIdx}`);
    if (!duesEl) return;

    const fees = initFeeLedger(s, mo, yr);
    const tuitionFee = fees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee'));
    const isTuitionPaid = tuitionFee ? tuitionFee.paid : false;

    const isExamMonth = ['September', 'December', 'March'].includes(mo);
    const exFee = fees.find(f => f.type === 'Exam Fee');
    const isExamPaid = (exFee && exFee.paid) || isExamFeeAlreadyPaid(s.id, mo, yr);

    let moDuesText = [];
    if (!isTuitionPaid && incSchool) {
      moDuesText.push(`School: ₹${schoolAmt}`);
    }
    if (isExamMonth && !isExamPaid && incExam) {
      moDuesText.push(`Exam: ₹${examAmt}`);
    }

    if (!moDuesText.length) {
      if (isTuitionPaid || isExamPaid) {
        moDuesText.push('Paid ✓');
      } else {
        moDuesText.push('–');
      }
    }

    duesEl.textContent = moDuesText.join(' · ');
  });

  let selectedItems = [];
  let baseSubtotal = 0;

  // 1. Previous Session Arrears (if checked)
  const checkedArrearsBoxes = Array.from(document.querySelectorAll('.comb-arrears-chk:checked'));
  checkedArrearsBoxes.forEach(box => {
    const remAmt = parseFloat(box.getAttribute?.('data-amount')) || 0;
    if (remAmt > 0) {
      selectedItems.push({
        isPreviousArrears: true,
        source: box.getAttribute?.('data-source') || 'config',
        session: box.getAttribute?.('data-session') || '',
        month: box.getAttribute?.('data-period') || 'Arrears',
        year: 0,
        type: box.getAttribute?.('data-cat') || 'Previous Session Arrears',
        rawType: box.getAttribute?.('data-rawcat') || box.getAttribute?.('data-cat') || 'Previous Session Arrears',
        baseAmount: remAmt
      });
      baseSubtotal += remAmt;
    }
  });

  // 2. Selected Current Session Months
  const checkedMonthBoxes = Array.from(document.querySelectorAll('.comb-month-chk:checked:not(:disabled)'));
  checkedMonthBoxes.forEach(box => {
    const parts = box.value.split('_');
    const mo = parts[0], yr = parseInt(parts[1]);
    const fees = initFeeLedger(s, mo, yr);

    // School Fee
    if (incSchool) {
      const tuitionFee = fees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee'));
      const isSchoolPaid = tuitionFee ? tuitionFee.paid : false;
      if (!isSchoolPaid) {
        const amt = tuitionFee
          ? (tuitionFee.partialRemaining !== undefined ? Number(tuitionFee.partialRemaining) : (schoolAmt - (Number(tuitionFee.partialPaid) || 0)))
          : schoolAmt;
        selectedItems.push({ month: mo, year: yr, type: 'School Fee', baseAmount: amt });
        baseSubtotal += amt;
      }
    }

    // Exam Fee (for September, December, March)
    if (incExam && ['September', 'December', 'March'].includes(mo)) {
      const exFee = fees.find(f => f.type === 'Exam Fee');
      const isExamPaid = (exFee && exFee.paid) || isExamFeeAlreadyPaid(s.id, mo, yr);
      if (!isExamPaid) {
        const amt = exFee
          ? (exFee.partialRemaining !== undefined ? Number(exFee.partialRemaining) : (examAmt - (Number(exFee.partialPaid) || 0)))
          : examAmt;
        selectedItems.push({ month: mo, year: yr, type: 'Exam Fee', baseAmount: amt });
        baseSubtotal += amt;
      }
    }
  });

  // 3. Admission Fee (One-Time per active session, mapped to April startY)
  if (incAdm) {
    const admFees = initFeeLedger(s, 'April', startY);
    const admObj = admFees.find(f => f.type === 'Admission Fee');
    const isPaid = admObj ? admObj.paid : false;
    if (!isPaid) {
      const amt = admObj
        ? (admObj.partialRemaining !== undefined ? Number(admObj.partialRemaining) : (admAmt - (Number(admObj.partialPaid) || 0)))
        : admAmt;
      selectedItems.push({ month: 'April', year: startY, type: 'Admission Fee', baseAmount: amt });
      baseSubtotal += amt;
    }
  }

  // Late Fee, Discount, Advance Credit
  const lateFee = Math.max(0, parseFloat(document.getElementById('cp_late_fee')?.value) || 0);
  const discType = document.getElementById('cp_disc_type')?.value || 'none';
  const discVal = Math.max(0, parseFloat(document.getElementById('cp_disc_val')?.value) || 0);
  const discDetailsEl = document.getElementById('cp_disc_details');
  if (discDetailsEl) {
    discDetailsEl.style.display = (discType !== 'none') ? 'block' : 'none';
  }

  let discAmt = 0;
  if (discType === 'fixed') {
    discAmt = Math.min(baseSubtotal, discVal);
  } else if (discType === 'percent') {
    discAmt = Math.min(baseSubtotal, Math.round((baseSubtotal * Math.min(100, discVal)) / 100));
  }

  let subtotal = baseSubtotal + lateFee - discAmt;
  let advBal = getStudentAdvanceBalance(s.id);
  let advApplied = 0;
  const useAdv = document.getElementById('cp_use_advance')?.checked || false;
  if (useAdv && advBal > 0) {
    advApplied = Math.min(advBal, subtotal);
  }

  const netPayable = Math.max(0, subtotal - advApplied);

  const netPayEl = document.getElementById('cp_net_payable');
  if (netPayEl) netPayEl.textContent = '₹' + netPayable.toLocaleString('en-IN');

  const amtReceivedInp = document.getElementById('cp_amt_received');
  if (amtReceivedInp && !manualReceived) {
    amtReceivedInp.value = netPayable;
  }

  const validReceived = amtReceivedInp ? (parseFloat(amtReceivedInp.value) || 0) : netPayable;
  const feedbackEl = document.getElementById('cp_feedback_banner');
  if (feedbackEl) {
    if (validReceived < netPayable) {
      feedbackEl.style.color = '#d35400';
      feedbackEl.textContent = `⚠️ Partial Payment: Remaining balance ₹${(netPayable - validReceived).toLocaleString('en-IN')} will stay due.`;
    } else if (validReceived > netPayable) {
      feedbackEl.style.color = 'var(--grn)';
      feedbackEl.textContent = `ℹ Overpayment: Excess ₹${(validReceived - netPayable).toLocaleString('en-IN')} will be credited to Student Advance Credit.`;
    } else {
      feedbackEl.style.color = 'var(--grn)';
      feedbackEl.textContent = '✓ Full payment confirmed.';
    }
  }

  // Update Footer UI
  const grandBadge = document.getElementById('combGrandTotalBadge');
  const previewEl = document.getElementById('combBreakdownPreview');
  const confirmBtn = document.getElementById('combPayConfirmBtn');

  if (grandBadge) {
    grandBadge.textContent = `Base Subtotal: ₹${baseSubtotal.toLocaleString('en-IN')} (${selectedItems.length} item${selectedItems.length !== 1 ? 's' : ''})`;
  }

  if (confirmBtn) {
    confirmBtn.disabled = (baseSubtotal === 0 || selectedItems.length === 0);
  }

  if (previewEl) {
    if (!selectedItems.length) {
      previewEl.innerHTML = '<span style="color:var(--txt2)">Select unpaid billing months above to see itemized breakdown</span>';
    } else {
      const monthsMap = {};
      selectedItems.forEach(it => {
        const k = it.isPreviousArrears ? `Arrears (${it.session})` : (it.type === 'Admission Fee' ? 'Admission Fee' : `${it.month} ${it.year}`);
        if (!monthsMap[k]) monthsMap[k] = [];
        monthsMap[k].push(it);
      });

      previewEl.innerHTML = Object.entries(monthsMap).map(([mName, arr]) => {
        const sub = arr.reduce((a, it) => a + it.baseAmount, 0);
        return `<div style="display:flex;justify-content:space-between;padding:2px 0;border-bottom:1px solid #f0f0f0">
          <span><strong>${mName}:</strong> ${arr.map(a => a.type).join(' + ')}</span>
          <span style="font-weight:600">₹${sub.toLocaleString('en-IN')}</span>
        </div>`;
      }).join('');
    }
  }
}

function procCombinedPay() {
  if (isCommittingPayment) return;
  if (!curFSid || curFSid === 'all') {
    toast('Please select an individual student first', 'warning');
    return;
  }
  const s = DB.students.find(x => x.id === curFSid);
  if (!s) return;

  const curSess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const [startY] = parseSessionYears(curSess);

  const dt = document.getElementById('cp_dt')?.value || new Date().toISOString().split('T')[0];
  const md = document.getElementById('cp_md')?.value || 'Cash';

  const incSchool = document.getElementById('cp_cat_school')?.checked || false;
  const incExam = document.getElementById('cp_cat_exam')?.checked || false;
  const incAdm = document.getElementById('cp_cat_admission')?.checked || false;

  const schoolAmt = Math.max(0, parseFloat(document.getElementById('cp_amt_school')?.value) || 0);
  const examAmt = Math.max(0, parseFloat(document.getElementById('cp_amt_exam')?.value) || 0);
  const admAmt = Math.max(0, parseFloat(document.getElementById('cp_amt_admission')?.value) || 0);

  let selectedItems = [];
  let baseSubtotal = 0;

  // 1. Previous Arrears
  const checkedArrearsBoxes = Array.from(document.querySelectorAll('.comb-arrears-chk:checked'));
  checkedArrearsBoxes.forEach(box => {
    const remAmt = parseFloat(box.getAttribute?.('data-amount')) || 0;
    if (remAmt > 0) {
      selectedItems.push({
        isPreviousArrears: true,
        source: box.getAttribute?.('data-source') || 'config',
        session: box.getAttribute?.('data-session') || '',
        month: box.getAttribute?.('data-period') || 'Arrears',
        year: 0,
        type: box.getAttribute?.('data-cat') || 'Previous Session Arrears',
        rawType: box.getAttribute?.('data-rawcat') || box.getAttribute?.('data-cat') || 'Previous Session Arrears',
        baseAmount: remAmt
      });
      baseSubtotal += remAmt;
    }
  });

  // 2. Current Session Months
  const checkedMonthBoxes = Array.from(document.querySelectorAll('.comb-month-chk:checked:not(:disabled)'));
  checkedMonthBoxes.forEach(box => {
    const parts = box.value.split('_');
    const mo = parts[0], yr = parseInt(parts[1]);
    const fees = initFeeLedger(s, mo, yr);

    // School Fee
    if (incSchool) {
      const tuitionFee = fees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee'));
      const isSchoolPaid = tuitionFee ? tuitionFee.paid : false;
      if (!isSchoolPaid) {
        const amt = tuitionFee
          ? (tuitionFee.partialRemaining !== undefined ? Number(tuitionFee.partialRemaining) : (schoolAmt - (Number(tuitionFee.partialPaid) || 0)))
          : schoolAmt;
        selectedItems.push({ month: mo, year: yr, type: 'School Fee', baseAmount: amt });
        baseSubtotal += amt;
      }
    }

    // Exam Fee (for September, December, March)
    if (incExam && ['September', 'December', 'March'].includes(mo)) {
      const exFee = fees.find(f => f.type === 'Exam Fee');
      const isExamPaid = (exFee && exFee.paid) || isExamFeeAlreadyPaid(s.id, mo, yr);
      if (!isExamPaid) {
        const amt = exFee
          ? (exFee.partialRemaining !== undefined ? Number(exFee.partialRemaining) : (examAmt - (Number(exFee.partialPaid) || 0)))
          : examAmt;
        selectedItems.push({ month: mo, year: yr, type: 'Exam Fee', baseAmount: amt });
        baseSubtotal += amt;
      }
    }
  });

  // 3. Admission Fee
  if (incAdm) {
    const admFees = initFeeLedger(s, 'April', startY);
    const admObj = admFees.find(f => f.type === 'Admission Fee');
    const isPaid = admObj ? admObj.paid : false;
    if (!isPaid) {
      const amt = admObj
        ? (admObj.partialRemaining !== undefined ? Number(admObj.partialRemaining) : (admAmt - (Number(admObj.partialPaid) || 0)))
        : admAmt;
      selectedItems.push({ month: 'April', year: startY, type: 'Admission Fee', baseAmount: amt });
      baseSubtotal += amt;
    }
  }

  if (selectedItems.length === 0 || baseSubtotal === 0) {
    toast('No unpaid fees were selected for payment!', 'warning');
    return;
  }

  // Late fee & Concession validation
  const lateFee = Math.max(0, parseFloat(document.getElementById('cp_late_fee')?.value) || 0);
  const discType = document.getElementById('cp_disc_type')?.value || 'none';
  const discVal = Math.max(0, parseFloat(document.getElementById('cp_disc_val')?.value) || 0);
  const discReason = document.getElementById('cp_disc_reason')?.value.trim() || '';
  const discAuth = document.getElementById('cp_disc_auth')?.checked || false;

  let discAmt = 0;
  if (discType === 'fixed') {
    discAmt = Math.min(baseSubtotal, discVal);
  } else if (discType === 'percent') {
    discAmt = Math.min(baseSubtotal, Math.round((baseSubtotal * Math.min(100, discVal)) / 100));
  }

  if (discAmt > 0 && !discReason) {
    toast('Please enter a concession / discount reason!', 'error');
    document.getElementById('cp_disc_reason')?.focus();
    return;
  }
  if (discAmt > 0 && !discAuth) {
    toast('Discount requires Principal / Admin authorization approval!', 'error');
    return;
  }

  let subtotal = baseSubtotal + lateFee - discAmt;
  let advBal = getStudentAdvanceBalance(s.id);
  let advApplied = 0;
  const useAdv = document.getElementById('cp_use_advance')?.checked || false;
  if (useAdv && advBal > 0) {
    advApplied = Math.min(advBal, subtotal);
  }

  const netPayable = Math.max(0, subtotal - advApplied);
  const amtReceivedVal = parseFloat(document.getElementById('cp_amt_received')?.value);
  const amtReceived = (!isNaN(amtReceivedVal) && amtReceivedVal >= 0) ? amtReceivedVal : netPayable;

  const confirmBtn = document.getElementById('combPayConfirmBtn');
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '⏳ Processing Payment...';
  }
  isCommittingPayment = true;

  try {
    const masterReceiptNo = getNextReceiptNumber();
    const cfg = getStudentFeeConfig(s.id);

    // 1. Sequentially allocate effective credit across selected items only
    let effectiveAllocatable = amtReceived + advApplied + discAmt;
    selectedItems.forEach(it => {
      if (it.isPreviousArrears) {
        const amtNeeded = it.baseAmount;
        const cov = Math.min(effectiveAllocatable, amtNeeded);
        effectiveAllocatable -= cov;
        if (it.source === 'config') {
          cfg.previousArrears = Math.max(0, (Number(cfg.previousArrears) || 0) - cov);
        } else if (it.source === 'fee_record') {
          Object.entries(DB.fees || {}).forEach(([k, arr]) => {
            if (!k.startsWith(s.id + '_') || !Array.isArray(arr)) return;
            const parts = k.split('_');
            const feeMo = parts[1], feeYr = parseInt(parts[2]);
            const mIdx = MONTHS_LIST.indexOf(feeMo);
            const fStartY = (mIdx < 9) ? feeYr : feeYr - 1;
            const fSess = `${fStartY}–${String(fStartY + 1).slice(-2)}`;
            const fSessAlt = `${fStartY}-${String(fStartY + 1).slice(-2)}`;
            if (it.session && it.session !== fSess && it.session !== fSessAlt) return;
            arr.forEach(f => {
              const matchesType = (f.type === it.type || f.type === it.rawType || (it.type === 'School Fee' && f.type === 'Tuition Fee'));
              if (matchesType && !f.paid) {
                if (cov >= amtNeeded) {
                  f.paid = true;
                  f.partialPaid = f.amount;
                  f.partialRemaining = 0;
                  f.receiptNo = masterReceiptNo;
                } else if (cov > 0) {
                  f.paid = false;
                  f.partialPaid = (Number(f.partialPaid) || 0) + cov;
                  f.partialRemaining = (Number(f.amount) || 0) - f.partialPaid;
                  f.receiptNo = masterReceiptNo;
                }
              }
            });
          });
        }
      } else {
        const key = `${s.id}_${it.month}_${it.year}`;
        if (!DB.fees[key]) DB.fees[key] = [];
        let f = DB.fees[key].find(x => x.type === it.type);
        if (!f) {
          f = { type: it.type, amount: it.baseAmount, paid: false, date: '', receiptNo: '', enabled: true };
          DB.fees[key].push(f);
        }
        f.date = dt;
        f.mode = md;

        const fullFee = Number(f.amount) || Number(it.baseAmount) || 0;
        const priorPaid = (f.partialPaid !== undefined && f.partialPaid !== null) ? Number(f.partialPaid) : (f.paid ? fullFee : 0);
        const allocatedForThis = Math.min(it.baseAmount, effectiveAllocatable);
        const newTotalPaid = priorPaid + allocatedForThis;

        if (newTotalPaid >= fullFee && fullFee > 0) {
          f.paid = true;
          f.partialPaid = fullFee;
          f.partialRemaining = 0;
          f.receiptNo = masterReceiptNo;
          effectiveAllocatable -= allocatedForThis;
        } else if (allocatedForThis > 0) {
          f.paid = false;
          f.partialPaid = newTotalPaid;
          f.partialRemaining = Math.max(0, fullFee - newTotalPaid);
          f.receiptNo = masterReceiptNo;
          effectiveAllocatable -= allocatedForThis;
        } else {
          f.paid = false;
          f.partialPaid = priorPaid;
          f.partialRemaining = Math.max(0, fullFee - priorPaid);
        }
      }
    });

    // 2. Adjust Advance Credit Balance
    const excessAdvance = Math.max(0, amtReceived - netPayable);
    if (advApplied > 0) {
      cfg.advanceBalance = Math.max(0, (Number(cfg.advanceBalance) || 0) - advApplied);
    }
    if (excessAdvance > 0) {
      cfg.advanceBalance = (Number(cfg.advanceBalance) || 0) + excessAdvance;
    }

    // 3. Save exactly 1 master audit record in DB.payments with grouped period label
    if (!DB.payments) DB.payments = [];
    const groupedItems = groupReceiptItems(selectedItems);
    const distinctCategories = [...new Set(selectedItems.map(it => it.type))];
    const periodLabel = groupedItems.map(it => `${it.type} (${it.period})`).join(', ');

    DB.payments.push({
      receiptNo: masterReceiptNo,
      studentId: s.id,
      studentName: s.name,
      admno: s.admno,
      cls: s.cls,
      section: s.section || 'A',
      amount: amtReceived,
      baseSubtotal: baseSubtotal,
      lateFee: lateFee,
      discountAmt: discAmt,
      discountType: discType,
      discountReason: discReason,
      discountAuthorizedBy: discAmt > 0 ? (DB.settings?.principalName || 'Tanmay Soni') : '',
      advanceApplied: advApplied,
      excessAdvance: excessAdvance,
      mode: md,
      date: dt,
      category: distinctCategories.join(' + '),
      period: periodLabel,
      session: curSess,
      items: selectedItems,
      reversed: false,
      voidReason: '',
      voidDate: ''
    });

    saveDB(true);
    closeM('combPayM');

    renderFeD();
    logActivity('Payment Recorded', `Combined payment of ₹${amtReceived} for ${s.name} (Receipt #${masterReceiptNo})`);
    toast(`Payment confirmed successfully! Receipt #${masterReceiptNo}`, 'success');

    // Automatically open official receipt modal
    showReceiptModal(masterReceiptNo);
  } catch (err) {
    console.error('Combined payment commit error:', err);
    toast('Error recording combined payment: ' + (err.message || 'Unknown error'), 'error');
  } finally {
    isCommittingPayment = false;
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = '✓ Confirm Combined Payment (1 Receipt)';
    }
  }
}

function openAdvPay() {
  if (!curFSid) {
    toast('Select a student first', 'warning');
    return;
  }
  const s = DB.students.find(x => x.id === curFSid);
  const c = s.cls;
  const struct = (DB.feeStructures && DB.feeStructures[c]) ? DB.feeStructures[c] : { tuition: 400, transport: 300, admission: 500 };
  const cfg = getStudentFeeConfig(s.id);
  const curSess = s.session || (DB.settings && DB.settings.currentSession) || '2026–27';
  const tuitionAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
    ? Number(cfg.customTuition) : struct.tuition;
  const admAmt = (cfg.customAdmission !== null && cfg.customAdmission !== undefined && cfg.customAdmission !== '' && !isNaN(Number(cfg.customAdmission)))
    ? Number(cfg.customAdmission) : (struct.admission || 500);
  const admAlreadyPaid = isAdmissionFeeAlreadyPaid(s.id, curSess);

  const curMo = document.getElementById('fe_mo')?.value || 'April';
  const curYr = parseInt(document.getElementById('fe_yr')?.value) || 2026;
  const startIdx = MONTHS_LIST.indexOf(curMo) >= 0 ? MONTHS_LIST.indexOf(curMo) : 0;

  // Build 12 months starting from selected month
  let monthsHtml = '';
  for (let i = 0; i < 12; i++) {
    const mIdx = (startIdx + i) % 12;
    const mo = MONTHS_LIST[mIdx];
    const yr = (mIdx < startIdx) ? curYr + 1 : curYr;
    const key = `${curFSid}_${mo}_${yr}`;
    const fees = DB.fees[key] || [];
    const tuitionPaid = fees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee') && f.paid);

    monthsHtml += `
      <label style="display:flex;align-items:center;gap:8px;padding:8px 12px;background:${tuitionPaid ? '#eafaf1' : '#fff'};border:1px solid ${tuitionPaid ? '#a9dfbf' : 'var(--bdr)'};border-radius:7px;cursor:${tuitionPaid ? 'default' : 'pointer'};margin-bottom:6px">
        <input type="checkbox" id="advm_${i}" value="${mo}_${yr}" ${tuitionPaid ? 'disabled checked' : ''} style="width:16px;height:16px;accent-color:var(--grn)" onchange="calcAdvTotal()">
        <div style="flex:1">
          <span style="font-weight:600;font-size:13px">${mo} ${yr}</span>
          ${tuitionPaid ? '<span style="margin-left:8px;font-size:11px;color:var(--grn);font-weight:600">✓ Already Paid</span>' : ''}
        </div>
        <span style="font-weight:600;color:var(--grn)">₹${tuitionAmt}</span>
      </label>`;
  }

  document.getElementById('advPayB').innerHTML = `
    <div style="background:var(--bg);border-radius:8px;padding:12px 14px;margin-bottom:12px">
      <div style="font-weight:600;font-size:14px">${s.name}</div>
      <div style="font-size:11.5px;color:var(--txt2)">${clL(s.cls)} (Sec ${s.section || 'A'}) | Adm: ${s.admno} | School Fee: ₹${tuitionAmt}/mo</div>
    </div>
    <div style="margin-bottom:10px;display:flex;gap:8px;align-items:center">
      <button class="btn bo bsm" onclick="selectAllAdvMonths()">Select All</button>
      <button class="btn bo bsm" onclick="clearAllAdvMonths()">Clear All</button>
      <span style="font-size:11.5px;color:var(--txt2)">Select the months you wish to pay in advance</span>
    </div>
    <div style="max-height:240px;overflow-y:auto;padding-right:4px">${monthsHtml}</div>
    <div style="background:var(--bg);border-radius:8px;padding:12px 14px;margin-top:12px">
      <div style="font-size:11.5px;font-weight:700;color:var(--txt2);margin-bottom:8px">Applicable Fee Categories & Amounts (Editable before payment):</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
        <div>
          <label style="display:flex;align-items:center;gap:4px;font-size:12px;font-weight:600;margin-bottom:4px">
            <input type="checkbox" id="adv_pay_tuition" ${cfg.tuition !== false ? 'checked' : ''} onchange="calcAdvTotal()"> School Fee
          </label>
          <input type="number" id="adv_amt_tuition" value="${tuitionAmt}" oninput="calcAdvTotal()" style="width:100%;border:1px solid var(--bdr);border-radius:4px;padding:4px 8px;font-size:12px">
        </div>
        <div>
          <label style="display:flex;align-items:center;gap:4px;font-size:12px;font-weight:600;margin-bottom:4px">
            <input type="checkbox" id="adv_pay_admission" ${!admAlreadyPaid && cfg.admission !== false ? 'checked' : ''} ${admAlreadyPaid ? 'disabled' : ''} onchange="calcAdvTotal()"> Admission Fee (1x) ${admAlreadyPaid ? '<span style="color:var(--grn);font-size:11px;font-weight:normal">(Already Paid)</span>' : ''}
          </label>
          <input type="number" id="adv_amt_admission" value="${admAmt}" ${admAlreadyPaid ? 'disabled' : ''} oninput="calcAdvTotal()" style="width:100%;border:1px solid var(--bdr);border-radius:4px;padding:4px 8px;font-size:12px">
        </div>
      </div>
      <div class="g2">
        <div class="fg"><label>Payment Date</label><input type="date" id="adv_dt" value="${new Date().toISOString().split('T')[0]}"></div>
        <div class="fg"><label>Payment Method</label><select id="adv_md"><option>Cash</option><option>UPI</option><option>Bank Transfer</option><option>Cheque</option><option>Other</option></select></div>
      </div>
    </div>
    <div style="background:var(--gl);border-radius:8px;padding:12px 14px;margin-top:10px;display:flex;justify-content:space-between;align-items:center">
      <div>
        <div style="font-size:11.5px;color:var(--grn)">Total Calculated Amount</div>
        <div style="font-size:22px;font-weight:700;color:var(--grn)" id="advTotalAmt">₹0</div>
      </div>
      <div style="text-align:right">
        <div style="font-size:11.5px;color:var(--grn);font-weight:600" id="advMonthCount">0 months selected</div>
        <div style="font-size:11px;color:var(--txt2)" id="advMonthRange"></div>
      </div>
    </div>`;
  openM('advPayM');
  calcAdvTotal();
}

function calcAdvTotal() {
  const payTuition = document.getElementById('adv_pay_tuition')?.checked || false;
  const payAdmission = document.getElementById('adv_pay_admission')?.checked || false;

  const tAmt = parseFloat(document.getElementById('adv_amt_tuition')?.value) || 0;
  const adAmt = parseFloat(document.getElementById('adv_amt_admission')?.value) || 0;

  let count = 0, total = 0, selectedMonths = [];
  for (let i = 0; i < 12; i++) {
    const el = document.getElementById('advm_' + i);
    if (el && el.checked && !el.disabled) {
      count++;
      if (payTuition) total += tAmt;
      const parts = el.value.split('_');
      selectedMonths.push(parts[0] + ' ' + parts[1]);
    }
  }
  if (payAdmission) total += adAmt;

  const amtEl = document.getElementById('advTotalAmt');
  const cntEl = document.getElementById('advMonthCount');
  const rngEl = document.getElementById('advMonthRange');
  if (amtEl) amtEl.textContent = '₹' + total.toLocaleString('en-IN');
  if (cntEl) cntEl.textContent = count + ' month' + (count !== 1 ? 's' : '') + ' selected';
  if (rngEl) {
    if (selectedMonths.length > 0) {
      rngEl.textContent = selectedMonths[0] + (selectedMonths.length > 1 ? ' → ' + selectedMonths[selectedMonths.length - 1] : '');
    } else {
      rngEl.textContent = '';
    }
  }
}

function selectAllAdvMonths() {
  for (let i = 0; i < 12; i++) {
    const el = document.getElementById('advm_' + i);
    if (el && !el.disabled) el.checked = true;
  }
  calcAdvTotal();
}
function clearAllAdvMonths() {
  for (let i = 0; i < 12; i++) {
    const el = document.getElementById('advm_' + i);
    if (el && !el.disabled) el.checked = false;
  }
  calcAdvTotal();
}

let isProcessingAdv = false;
function procAdvPay() {
  if (isProcessingAdv || !curFSid) return;
  const btn = document.getElementById('advPayConfirmBtn');
  if (btn) btn.disabled = true;
  isProcessingAdv = true;

  try {
    const s = DB.students.find(x => x.id === curFSid);
    const dt = document.getElementById('adv_dt').value || new Date().toISOString().split('T')[0];
    const md = document.getElementById('adv_md').value;

    const payTuition = document.getElementById('adv_pay_tuition')?.checked || false;
    const payTransport = document.getElementById('adv_pay_transport')?.checked || false;
    const payAdmission = document.getElementById('adv_pay_admission')?.checked || false;

    const tAmt = parseFloat(document.getElementById('adv_amt_tuition')?.value) || 0;
    const trAmt = parseFloat(document.getElementById('adv_amt_transport')?.value) || 0;
    const adAmt = parseFloat(document.getElementById('adv_amt_admission')?.value) || 0;

    let total = 0, paidMonths = [];
    const masterReceiptNo = getNextReceiptNumber();

    for (let i = 0; i < 12; i++) {
      const el = document.getElementById('advm_' + i);
      if (el && el.checked && !el.disabled) {
        const parts = el.value.split('_');
        const mo = parts[0], yr = parts[1];
        const key = `${curFSid}_${mo}_${yr}`;
        if (!DB.fees[key]) DB.fees[key] = [];

        if (payTuition) {
          let f = DB.fees[key].find(x => x.type === 'School Fee' || x.type === 'Tuition Fee');
          if (!f) {
            f = { type: 'School Fee', amount: tAmt, paid: false, date: '', receiptNo: '', enabled: true };
            DB.fees[key].push(f);
          }
          if (!f.paid) {
            f.paid = true;
            f.amount = tAmt;
            f.date = dt;
            f.mode = md;
            f.receiptNo = masterReceiptNo;
            total += tAmt;
            paidMonths.push(mo + ' ' + yr);
          }
        }
      }
    }

    // One-time admission fee allocation in current month
    if (payAdmission) {
      const curKey = feK();
      if (!DB.fees[curKey]) DB.fees[curKey] = [];
      let admFee = DB.fees[curKey].find(x => x.type === 'Admission Fee');
      if (!admFee) {
        admFee = { type: 'Admission Fee', amount: adAmt, paid: false, date: '', receiptNo: '', enabled: true };
        DB.fees[curKey].push(admFee);
      }
      if (!admFee.paid) {
        admFee.paid = true;
        admFee.amount = adAmt;
        admFee.date = dt;
        admFee.mode = md;
        admFee.receiptNo = masterReceiptNo;
        total += adAmt;
      }
    }

    if (total === 0) {
      toast('No unpaid months or categories selected!', 'warning');
      return;
    }

    if (!DB.payments) DB.payments = [];
    DB.payments.push({
      receiptNo: masterReceiptNo,
      studentId: s.id,
      studentName: s.name,
      admno: s.admno,
      cls: s.cls,
      amount: total,
      mode: md,
      date: dt,
      category: 'Advance Fee (' + paidMonths.length + ' Months)',
      period: paidMonths.length > 0 ? (paidMonths[0] + ' → ' + paidMonths[paidMonths.length - 1]) : '',
      session: DB.settings.currentSession || '2026–27'
    });

    saveDB(true);
    closeM('advPayM');
    renderFeD();
    logActivity('Advance Fee Collected', `Collected ₹${total} advance fee for ${s.name} (${paidMonths.length} months) - Receipt #${masterReceiptNo}`);
    toast(`Advance fee of ₹${total.toLocaleString('en-IN')} collected successfully!`);
    showAdvReceipt(s, paidMonths, total, dt, md, masterReceiptNo, false, payAdmission, tAmt, 0, adAmt);
  } finally {
    isProcessingAdv = false;
    if (btn) btn.disabled = false;
  }
}

function showAdvReceipt(s, months, total, dt, md, receiptNo, withTransport, withAdmission, tAmt, trAmt, adAmt) {
  const rcB = document.getElementById('rcB');
  const settings = DB.settings || {};

  const perMonthBreak = months.map(m => `
    <div class="rr">
      <span style="color:var(--txt2)">${m}</span>
      <span>₹${tAmt.toLocaleString('en-IN')}</span>
    </div>`).join('');

  const admRow = withAdmission ? `
    <div class="rr">
      <span style="color:var(--txt2)">Admission Fee (One-Time)</span>
      <span>₹${adAmt.toLocaleString('en-IN')}</span>
    </div>` : '';

  const logoHtml = settings.schoolLogo
    ? `<img src="${settings.schoolLogo}" style="width:50px;height:50px;border-radius:50%;object-fit:cover;margin-bottom:6px" onerror="this.style.display='none'">`
    : '';

  rcB.innerHTML = `
    <div class="rcpt" id="pRcpt">
      <div class="rh">
        ${logoHtml}
        <div style="font-weight:700;font-size:14px;color:var(--red)">${settings.schoolName || 'School Management System'}</div>
        <div style="font-size:11px;color:var(--txt2)">${settings.schoolAddr || ''} | Phone: ${settings.schoolPhone || ''}</div>
        <div style="margin-top:7px"><span style="background:#fef3cd;color:#856404;padding:3px 12px;border-radius:20px;font-size:11.5px;font-weight:700">ADVANCE FEE RECEIPT</span></div>
      </div>
      <div class="rr"><span style="color:var(--txt2)">Receipt Number</span><span style="font-weight:700;color:var(--blu)">${receiptNo}</span></div>
      <div class="rr"><span style="color:var(--txt2)">Student Name</span><span style="font-weight:600">${s.name}</span></div>
      <div class="rr"><span style="color:var(--txt2)">Admission No</span><span>${s.admno}</span></div>
      <div class="rr"><span style="color:var(--txt2)">Class & Section</span><span>${clL(s.cls)} (Sec ${s.section || 'A'})</span></div>
      <div class="rr"><span style="color:var(--txt2)">Advance Period</span><span>${months[0]} → ${months[months.length - 1]}</span></div>
      <div class="rr"><span style="color:var(--txt2)">Months Paid</span><span style="font-weight:600">${months.length} Months</span></div>
      <div style="background:var(--bg);border-radius:6px;padding:8px 10px;margin:8px 0;font-size:12px">
        <div style="font-size:10.5px;color:var(--txt2);margin-bottom:4px">Month-wise Fee Allocation:</div>
        ${perMonthBreak}
      </div>
      ${admRow}
      <div class="rr"><span style="color:var(--txt2)">Payment Method</span><span>${md}</span></div>
      <div class="rr"><span style="color:var(--txt2)">Payment Date</span><span>${dt}</span></div>
      <div class="rt"><span>Total Amount Collected</span><span style="color:var(--grn)">₹${total.toLocaleString('en-IN')}</span></div>
      <div style="margin-top:14px;font-size:10.5px;color:var(--txt2);text-align:center">Principal: ${settings.principalName || ''}</div>
    </div>`;
  openM('rcC');
}

// 12-Month Paid Status Calendar
function showAdvStatus() {
  if (!curFSid) {
    toast('Select a student first', 'warning');
    return;
  }
  const s = DB.students.find(x => x.id === curFSid);
  const c = s.cls;
  const struct = (DB.feeStructures && DB.feeStructures[c]) ? DB.feeStructures[c] : { tuition: 400, transport: 300, admission: 500 };
  const cfg = (DB.feeConfig && DB.feeConfig[s.id]) ? DB.feeConfig[s.id] : {};

  const curYr = new Date().getFullYear();
  let statusRows = '';
  let paidCount = 0, dueCount = 0;

  for (let i = 0; i < 12; i++) {
    const mo = MONTHS_LIST[i];
    const yr = i >= 9 ? curYr + 1 : curYr;
    const key = `${curFSid}_${mo}_${yr}`;
    const fees = DB.fees[key] || [];

    const isNA = (cfg.tuition === false);
    const tuition = fees.find(f => (f.type === 'School Fee' || f.type === 'Tuition Fee'));
    const isPaid = tuition && tuition.paid;

    if (isPaid) paidCount++;
    else if (!isNA) dueCount++;

    statusRows += `
      <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--bdr);background:${isPaid ? '#eafaf1' : isNA ? '#f8f9fa' : '#fff'}">
        <div style="font-weight:600">${mo} ${yr}</div>
        <div style="display:flex;align-items:center;gap:8px">
          ${isPaid ? `<span style="font-size:11px;color:var(--txt2)">${tuition.mode || 'Cash'} (${tuition.date || ''})</span>` : ''}
          <span class="chip ${isPaid ? 'cg' : isNA ? 'cgr' : 'cr'}">${isPaid ? '✓ Paid' : isNA ? 'N/A' : 'Due'}</span>
          <span style="font-weight:600;color:${isPaid ? 'var(--grn)' : 'var(--red)'}">₹${struct.tuition}</span>
        </div>
      </div>`;
  }

  document.getElementById('advStatusBody').innerHTML = `
    <div style="background:var(--bg);border-radius:8px;padding:12px 14px;margin-bottom:12px">
      <div style="font-weight:600;font-size:14px">${s.name}</div>
      <div style="font-size:11.5px;color:var(--txt2)">${clL(s.cls)} (Sec ${s.section || 'A'}) | Adm: ${s.admno} | School Fee: ₹${struct.tuition}/month</div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
      <div style="background:var(--gl);border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:20px;font-weight:700;color:var(--grn)">${paidCount}</div>
        <div style="font-size:11px;color:var(--grn)">Months Paid ✓</div>
      </div>
      <div style="background:var(--rl);border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:20px;font-weight:700;color:var(--red)">${dueCount}</div>
        <div style="font-size:11px;color:var(--red)">Months Outstanding</div>
      </div>
    </div>
    <div style="border:1px solid var(--bdr);border-radius:8px;overflow:hidden">${statusRows}</div>`;
  openM('advStatusM');
}

// ============================================================
// 8. FEE REMINDERS
// ============================================================
function fillRmSessions() {
  const sel = document.getElementById('rm_sess');
  if (!sel) return;
  const cur = sel.value || (DB.settings && DB.settings.currentSession) || '2026–27';
  sel.innerHTML = '';
  (DB.sessions || []).forEach(sess => {
    sel.innerHTML += `<option value="${sess.name}"${sess.name === cur ? ' selected' : ''}>${sess.name}</option>`;
  });
  if (!sel.value && DB.sessions && DB.sessions.length > 0) {
    sel.value = DB.sessions[0].name;
  }
}

function fillRmClasses() {
  const sel = document.getElementById('rm_cl');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = '<option value="">All Classes</option>';
  CLASSES.forEach(c => {
    sel.innerHTML += `<option value="${c}">${clL(c)}</option>`;
  });
  if (cur) sel.value = cur;
}

function onReminderViewTypeChange() {
  const vt = document.getElementById('rm_view_type')?.value || 'session';
  const wrap = document.getElementById('rm_month_year_wrap');
  const moEl = document.getElementById('rm_mo');
  const yrEl = document.getElementById('rm_yr');
  if (wrap) {
    if (vt === 'month') {
      wrap.style.display = 'inline-flex';
      if (moEl) moEl.disabled = false;
      if (yrEl) yrEl.disabled = false;
    } else {
      wrap.style.display = 'none';
      if (moEl) moEl.disabled = true;
      if (yrEl) yrEl.disabled = true;
    }
  }
  loadReminders();
}

function getRemindersDueList() {
  const cls = document.getElementById('rm_cl')?.value || '';
  const sess = (DB.settings && DB.settings.currentSession) || '2026–27';
  const viewType = document.getElementById('rm_view_type')?.value || 'session';
  const mo = document.getElementById('rm_mo')?.value || 'April';
  const yr = parseInt(document.getElementById('rm_yr')?.value) || 2026;
  const [startY, endY] = parseSessionYears(sess);

  let students = (DB.students || []).filter(s => s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni');
  if (cls) students = students.filter(s => s.cls === cls);

  const dueList = [];

  if (viewType === 'month') {
    if (!isFeeRecordCurrentlyDue(mo, yr, sess)) {
      return { dueList: [], isFutureMonth: true, mo, yr, sess, viewType, cls };
    }

    students.forEach(s => {
      if (!isPeriodValidForStudent(s, mo, yr)) return;

      const key = `${s.id}_${mo}_${yr}`;
      const fees = (DB.fees && DB.fees[key]) ? DB.fees[key] : null;
      const breakdown = [];
      let currentDuesTotal = 0;

      // 1. School Fee for this month
      let schoolDue = 0;
      if (Array.isArray(fees) && fees.length > 0) {
        const sf = fees.find(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
        if (sf && !sf.paid) {
          const amt = Number(sf.amount) || 0;
          const pPaid = Number(sf.partialPaid) || 0;
          schoolDue = (sf.partialRemaining !== undefined && sf.partialRemaining !== null) ? Number(sf.partialRemaining) : (amt - pPaid);
        }
      } else {
        const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { tuition: 400 };
        const cfg = getStudentFeeConfig(s.id);
        if (cfg.tuition !== false) {
          const schoolAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
            ? Number(cfg.customTuition) : struct.tuition;
          let paidAmt = 0;
          ensurePerformanceIndices();
          const stPayments = _idxPaymentsByStudent.get(s.id) || [];
          stPayments.forEach(p => {
            if (!p.reversed && Array.isArray(p.items)) {
              p.items.forEach(it => {
                if (it.month === mo && Number(it.year) === Number(yr) && (it.type === 'School Fee' || it.type === 'Tuition')) {
                  paidAmt += (Number(it.baseAmount || it.amount) || 0);
                }
              });
            }
          });
          schoolDue = Math.max(0, schoolAmt - paidAmt);
        }
      }

      if (schoolDue > 0) {
        const itemSess = getAcademicSessionForPeriod(mo, yr) || sess;
        breakdown.push({
          category: 'School Fee',
          period: `${mo} ${itemSess}`,
          amount: schoolDue
        });
        currentDuesTotal += schoolDue;
      }

      // 2. Exam Fee (September, December, March only)
      if (['September', 'December', 'March'].includes(mo)) {
        const examAlreadyPaid = isExamFeeAlreadyPaid(s.id, mo, yr);
        if (!examAlreadyPaid) {
          let examDue = 0;
          if (Array.isArray(fees) && fees.length > 0) {
            const ef = fees.find(f => f.enabled !== false && f.type === 'Exam Fee');
            if (ef && !ef.paid) {
              const amt = Number(ef.amount) || 0;
              const pPaid = Number(ef.partialPaid) || 0;
              examDue = (ef.partialRemaining !== undefined && ef.partialRemaining !== null) ? Number(ef.partialRemaining) : (amt - pPaid);
            }
          } else {
            const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { examFee: 200 };
            const cfg = getStudentFeeConfig(s.id);
            if (cfg.examEnabled !== false) {
              examDue = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
                ? Number(cfg.examFee) : (struct.examFee || 200);
            }
          }
          if (examDue > 0) {
            breakdown.push({
              category: 'Exam Fee',
              period: `${mo} ${yr}`,
              amount: examDue
            });
            currentDuesTotal += examDue;
          }
        }
      }

      // 3. Admission Fee (April only)
      if (mo === 'April') {
        const admStat = getStudentAdmissionFeeStatus(s.id, sess);
        if (admStat.isDue && admStat.remainingAmount > 0) {
          breakdown.push({
            category: 'Admission Fee',
            period: `April ${yr}`,
            amount: admStat.remainingAmount
          });
          currentDuesTotal += admStat.remainingAmount;
        }
      }

      // In month view: fetch previous-session arrears for student
      const arrearsItems = getStudentPreviousArrearsBreakdown(s, sess);
      const previousArrearsTotal = arrearsItems.reduce((acc, it) => acc + (Number(it.remainingAmount) || 0), 0);

      // Total for this reminder entry
      const totalAmount = currentDuesTotal + previousArrearsTotal;

      if (currentDuesTotal > 0 || previousArrearsTotal > 0) {
        dueList.push({
          admno: s.admno,
          name: s.name,
          cls: s.cls,
          sec: s.sec || '',
          father: s.father || '–',
          phone: s.phone || '–',
          duePeriod: `${mo} ${yr}`,
          previousArrears: arrearsItems,
          previousArrearsTotal: previousArrearsTotal,
          breakdown: breakdown,
          currentDuesTotal: currentDuesTotal,
          totalAmount: totalAmount
        });
      }
    });

    return { dueList, isFutureMonth: false, mo, yr, sess, viewType, cls };
  }

  // viewType === 'session' (Full Session)
  students.forEach(s => {
    const breakdown = [];
    let currentDuesTotal = 0;
    const schoolRanges = [];

    // A. School Fee - gather all due months in session
    const unpaidSchoolMonths = [];
    MONTHS_LIST.forEach((m, idx) => {
      const y = (idx < 9) ? startY : endY;
      if (isFeeRecordCurrentlyDue(m, y, sess) && isPeriodValidForStudent(s, m, y)) {
        const key = `${s.id}_${m}_${y}`;
        const fees = (DB.fees && DB.fees[key]) ? DB.fees[key] : null;
        let rem = 0;
        if (Array.isArray(fees) && fees.length > 0) {
          const sf = fees.find(f => f.enabled !== false && (f.type === 'School Fee' || f.type === 'Tuition Fee'));
          if (sf && !sf.paid) {
            const amt = Number(sf.amount) || 0;
            const pPaid = Number(sf.partialPaid) || 0;
            rem = (sf.partialRemaining !== undefined && sf.partialRemaining !== null) ? Number(sf.partialRemaining) : (amt - pPaid);
          }
        } else {
          const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { tuition: 400 };
          const cfg = getStudentFeeConfig(s.id);
          if (cfg.tuition !== false) {
            const schoolAmt = (cfg.customTuition !== null && cfg.customTuition !== undefined && cfg.customTuition !== '' && !isNaN(Number(cfg.customTuition)))
              ? Number(cfg.customTuition) : struct.tuition;
            let paidAmt = 0;
            ensurePerformanceIndices();
            const stPayments = _idxPaymentsByStudent.get(s.id) || [];
            stPayments.forEach(p => {
              if (!p.reversed && Array.isArray(p.items)) {
                p.items.forEach(it => {
                  if (it.month === m && Number(it.year) === Number(y) && (it.type === 'School Fee' || it.type === 'Tuition')) {
                    paidAmt += (Number(it.baseAmount || it.amount) || 0);
                  }
                });
              }
            });
            rem = Math.max(0, schoolAmt - paidAmt);
          }
        }

        if (rem > 0) {
          unpaidSchoolMonths.push({
            month: m,
            year: y,
            mIdx: idx,
            remaining: rem
          });
        }
      }
    });

    // Group consecutive unpaid School Fee months into ranges
    if (unpaidSchoolMonths.length > 0) {
      const groups = [];
      let curGroup = [unpaidSchoolMonths[0]];
      for (let i = 1; i < unpaidSchoolMonths.length; i++) {
        const prev = unpaidSchoolMonths[i - 1];
        const curr = unpaidSchoolMonths[i];
        if (curr.mIdx === prev.mIdx + 1) {
          curGroup.push(curr);
        } else {
          groups.push(curGroup);
          curGroup = [curr];
        }
      }
      groups.push(curGroup);

      groups.forEach(grp => {
        let periodText = '';
        const first = grp[0];
        const last = grp[grp.length - 1];
        const itemSess = getAcademicSessionForPeriod(first.month, first.year) || sess;
        if (grp.length === 1) {
          periodText = `${first.month} ${itemSess}`;
        } else {
          periodText = `${first.month}–${last.month} ${itemSess}`;
        }
        const totalRem = grp.reduce((acc, it) => acc + it.remaining, 0);
        schoolRanges.push(periodText);
        breakdown.push({
          category: 'School Fee',
          period: periodText,
          amount: totalRem
        });
        currentDuesTotal += totalRem;
      });
    }

    // B. Exam Fee
    const examMonths = [
      { mo: 'September', yr: startY, label: 'Half-Yearly' },
      { mo: 'December', yr: startY, label: 'Periodic Test 2' },
      { mo: 'March', yr: endY, label: 'Annual Exam' }
    ];
    examMonths.forEach(em => {
      if (isFeeRecordCurrentlyDue(em.mo, em.yr, sess)) {
        const examPaid = isExamFeeAlreadyPaid(s.id, em.mo, em.yr);
        if (!examPaid) {
          const key = `${s.id}_${em.mo}_${em.yr}`;
          const fees = (DB.fees && DB.fees[key]) ? DB.fees[key] : null;
          let examDue = 0;
          if (Array.isArray(fees) && fees.length > 0) {
            const ef = fees.find(f => f.enabled !== false && f.type === 'Exam Fee');
            if (ef && !ef.paid) {
              const amt = Number(ef.amount) || 0;
              const pPaid = Number(ef.partialPaid) || 0;
              examDue = (ef.partialRemaining !== undefined && ef.partialRemaining !== null) ? Number(ef.partialRemaining) : (amt - pPaid);
            }
          } else {
            const struct = (DB.feeStructures && DB.feeStructures[s.cls]) ? DB.feeStructures[s.cls] : { examFee: 200 };
            const cfg = getStudentFeeConfig(s.id);
            if (cfg.examEnabled !== false) {
              examDue = (cfg.examFee !== null && cfg.examFee !== undefined && cfg.examFee !== '' && !isNaN(Number(cfg.examFee)))
                ? Number(cfg.examFee) : (struct.examFee || 200);
            }
          }
          if (examDue > 0) {
            breakdown.push({
              category: 'Exam Fee',
              period: `${em.mo} ${em.yr}`,
              amount: examDue
            });
            currentDuesTotal += examDue;
          }
        }
      }
    });

    // C. Admission Fee
    const admStat = getStudentAdmissionFeeStatus(s.id, sess);
    if (admStat.isDue && admStat.remainingAmount > 0) {
      breakdown.push({
        category: 'Admission Fee',
        period: `Session ${sess}`,
        amount: admStat.remainingAmount
      });
      currentDuesTotal += admStat.remainingAmount;
    }

    // D. Previous Session Arrears (Carried forward from academic sessions prior to current session)
    const arrearsItems = getStudentPreviousArrearsBreakdown(s, sess);
    const previousArrearsTotal = arrearsItems.reduce((acc, it) => acc + (Number(it.remainingAmount) || 0), 0);

    const totalAmount = currentDuesTotal + previousArrearsTotal;

    if (totalAmount > 0) {
      let mainPeriod = '';
      if (schoolRanges.length > 0) {
        mainPeriod = schoolRanges.join(', ');
      } else if (breakdown.some(b => b.category === 'Exam Fee')) {
        mainPeriod = breakdown.find(b => b.category === 'Exam Fee').period;
      } else if (breakdown.some(b => b.category === 'Admission Fee')) {
        mainPeriod = `Session ${sess}`;
      } else if (arrearsItems.length > 0) {
        mainPeriod = `Session ${arrearsItems[0].session}`;
      } else {
        mainPeriod = `Session ${sess}`;
      }

      dueList.push({
        admno: s.admno,
        name: s.name,
        cls: s.cls,
        sec: s.sec || '',
        father: s.father || '–',
        phone: s.phone || '–',
        duePeriod: mainPeriod,
        previousArrears: arrearsItems,
        previousArrearsTotal: previousArrearsTotal,
        breakdown: breakdown, // current-session dues ONLY!
        currentDuesTotal: currentDuesTotal,
        totalAmount: totalAmount
      });
    }
  });

  return { dueList, isFutureMonth: false, mo, yr, sess, viewType, cls };
}

function formatStudentPreviousArrearsRows(previousArrears, isHtml = false) {
  if (!Array.isArray(previousArrears) || previousArrears.length === 0) {
    return isHtml
      ? `<span style="color:var(--txt2);font-size:11.5px">No Arrears</span>`
      : `<span style="color:#888;font-size:11px">No Arrears</span>`;
  }

  const schoolFees = [];
  const examFeesBySession = {};
  const otherFees = [];
  const unallocatedList = [];

  previousArrears.forEach(it => {
    const isUnalloc = (it.source === 'config' || it.isUnallocated || (it.category && it.category.includes('Unallocated')) || it.category === 'Previous Session Arrears' || it.category === 'Previous Arrears' || it.period === 'Historical period unavailable');
    if (isUnalloc) {
      unallocatedList.push(it);
      return;
    }

    const rawCat = (it.category === 'Tuition Fee' || it.category === 'Tuition') ? 'School Fee' : (it.category || 'School Fee');
    if (rawCat === 'School Fee') {
      schoolFees.push(it);
    } else if (rawCat === 'Exam Fee') {
      const sess = it.session || 'Previous Session';
      if (!examFeesBySession[sess]) examFeesBySession[sess] = [];
      examFeesBySession[sess].push(it);
    } else {
      otherFees.push(it);
    }
  });

  const outputRows = [];

  // 1. School Fees
  schoolFees.forEach(it => {
    let monthRange = '';
    if (it.startMo && it.endMo) {
      monthRange = (it.startMo === it.endMo) ? it.startMo : `${it.startMo}–${it.endMo}`;
    } else if (it.period) {
      const p = it.period.replace(/Session\s+[\d–-]+/i, '').trim();
      const cleanP = p.replace(/\s+\d{4}/g, '').trim();
      monthRange = cleanP || p;
    }
    const sess = it.session || '';
    const periodText = sess ? `${monthRange} ${sess}` : monthRange;
    const amt = Number(it.remainingAmount) || 0;
    const amtHtml = isHtml
      ? `<span style="font-weight:600">₹${amt.toLocaleString('en-IN')}</span>`
      : `₹${amt.toLocaleString('en-IN')}`;
    outputRows.push(`${escapeHtml(periodText)} — ${amtHtml}`);
  });

  // 2. Exam Fees (grouped by session)
  Object.keys(examFeesBySession).forEach(sess => {
    const exams = examFeesBySession[sess];
    const parts = exams.map(it => {
      const mo = it.startMo || it.mo || (it.period ? it.period.replace(/\s+\d{4}/g, '').trim() : 'Exam');
      const amt = Number(it.remainingAmount) || 0;
      const amtHtml = isHtml
        ? `<span style="font-weight:600">₹${amt.toLocaleString('en-IN')}</span>`
        : `₹${amt.toLocaleString('en-IN')}`;
      return `${escapeHtml(mo)} ${escapeHtml(sess)} — ${amtHtml}`;
    });
    outputRows.push(`Exam Fee: ${parts.join('; ')}`);
  });

  // 3. Other Fees (e.g. Admission Fee, Transport Fee)
  otherFees.forEach(it => {
    const rawCat = it.category || 'Fee';
    const sess = it.session || '';
    let periodText = sess;
    if (it.startMo && it.endMo) {
      const m = (it.startMo === it.endMo) ? it.startMo : `${it.startMo}–${it.endMo}`;
      periodText = sess ? `${m} ${sess}` : m;
    } else if (it.period) {
      const p = it.period.replace(/Session\s+[\d–-]+/i, '').trim();
      const cleanP = p.replace(/\s+\d{4}/g, '').trim();
      const m = cleanP || p;
      periodText = sess ? `${m} ${sess}` : m;
    }
    const amt = Number(it.remainingAmount) || 0;
    const amtHtml = isHtml
      ? `<span style="font-weight:600">₹${amt.toLocaleString('en-IN')}</span>`
      : `₹${amt.toLocaleString('en-IN')}`;
    outputRows.push(`${escapeHtml(rawCat)}: ${escapeHtml(periodText)} — ${amtHtml}`);
  });

  // 4. Unallocated / Fallback records without month info
  unallocatedList.forEach(it => {
    const fallback = it.session || 'Previous Arrears';
    const amt = Number(it.remainingAmount) || 0;
    const amtHtml = isHtml
      ? `<span style="font-weight:600">₹${amt.toLocaleString('en-IN')}</span>`
      : `₹${amt.toLocaleString('en-IN')}`;
    outputRows.push(`${escapeHtml(fallback)} — ${amtHtml}`);
  });

  if (outputRows.length === 0) {
    return isHtml
      ? `<span style="color:var(--txt2);font-size:11.5px">No Arrears</span>`
      : `<span style="color:#888;font-size:11px">No Arrears</span>`;
  }

  return isHtml
    ? `<div style="font-size:11.5px;line-height:1.45;color:var(--txt)">${outputRows.map(r => `<div style="margin-bottom:2px">${r}</div>`).join('')}</div>`
    : `<div style="font-size:11px;line-height:1.4">${outputRows.map(r => `<div>${r}</div>`).join('')}</div>`;
}

function loadReminders() {
  const tb = document.getElementById('rmTb');
  const stats = document.getElementById('rmStats');
  if (!tb) return;

  const res = getRemindersDueList();
  const { dueList, isFutureMonth, mo, yr, sess, viewType } = res;

  if (isFutureMonth) {
    if (stats) {
      stats.innerHTML = `<div style="background:var(--bl);border-radius:8px;padding:10px 16px;text-align:center;flex:1;color:var(--blu);font-weight:600">
        ℹ ${mo} ${yr} is in a future period and not currently due for active session ${sess}.
      </div>`;
    }
    tb.innerHTML = `<tr><td colspan="8"><div class="empty" style="color:var(--txt2)">${mo} ${yr} is not yet due under the academic session schedule.</div></td></tr>`;
    return;
  }

  const totalDue = dueList.reduce((a, r) => a + r.totalAmount, 0);
  const studentCount = dueList.length;

  if (stats) {
    stats.innerHTML = `
      <div style="background:var(--rl);border-radius:8px;padding:10px 16px;text-align:center;flex:1">
        <div style="font-size:20px;font-weight:700;color:var(--red)">${dueList.length}</div>
        <div style="font-size:11px;color:var(--red)">Outstanding Entries</div>
      </div>
      <div style="background:var(--yl);border-radius:8px;padding:10px 16px;text-align:center;flex:1">
        <div style="font-size:20px;font-weight:700;color:#9a7d0a">${studentCount}</div>
        <div style="font-size:11px;color:#9a7d0a">Students with Dues</div>
      </div>
      <div style="background:var(--gl);border-radius:8px;padding:10px 16px;text-align:center;flex:1">
        <div style="font-size:20px;font-weight:700;color:var(--grn)">₹${totalDue.toLocaleString('en-IN')}</div>
        <div style="font-size:11px;color:var(--grn)">Total Outstanding Amount</div>
      </div>`;
  }

  if (!dueList.length) {
    const scopeLabel = viewType === 'session' ? `Academic Session ${sess}` : `${mo} ${yr}`;
    tb.innerHTML = `<tr><td colspan="8"><div class="empty" style="color:var(--grn)">✓ No outstanding dues found for ${scopeLabel}!</div></td></tr>`;
    return;
  }

  tb.innerHTML = dueList.map(r => {
    const arrearsHtml = formatStudentPreviousArrearsRows(r.previousArrears, true);

    const breakdownHtml = (r.breakdown && r.breakdown.length > 0)
      ? `<div style="font-size:11.5px;line-height:1.45;color:var(--txt)">
          ${r.breakdown.map(it => `<div style="margin-bottom:2px">• <strong>${it.category}</strong>: ${it.period} — <span style="font-weight:600">₹${Number(it.amount).toLocaleString('en-IN')}</span></div>`).join('')}
        </div>`
      : `<span style="color:var(--txt2);font-size:11.5px">No Current Dues</span>`;

    return `<tr>
      <td style="padding:7px 10px;text-align:center;vertical-align:middle;white-space:nowrap"><span class="chip cb2">${r.admno}</span></td>
      <td style="padding:7px 10px;text-align:left;vertical-align:middle"><strong>${r.name}</strong></td>
      <td style="padding:7px 10px;text-align:left;vertical-align:middle;white-space:nowrap"><span class="chip cr">${clL(r.cls)}${r.sec ? ' (' + r.sec + ')' : ''}</span></td>
      <td style="padding:7px 10px;text-align:left;vertical-align:middle">${r.father}</td>
      <td style="padding:7px 10px;text-align:left;vertical-align:middle;white-space:nowrap"><a href="tel:${r.phone}" style="color:var(--blu);font-weight:600;text-decoration:none;display:inline-flex;align-items:center;gap:5px;white-space:nowrap"><span style="flex-shrink:0">📞</span><span>${r.phone}</span></a></td>
      <td style="padding:7px 10px;text-align:left;vertical-align:middle">${arrearsHtml}</td>
      <td style="padding:7px 10px;text-align:left;vertical-align:middle">${breakdownHtml}</td>
      <td style="padding:7px 10px;font-weight:700;color:var(--red);text-align:right;white-space:nowrap;font-size:13px;vertical-align:middle">₹${Number(r.totalAmount).toLocaleString('en-IN')}</td>
    </tr>`;
  }).join('');
}

function printReminders() {
  const res = getRemindersDueList();
  const { dueList, isFutureMonth, mo, yr, sess, viewType, cls } = res;
  const clLabel = cls ? clL(cls) : 'All Classes';
  const s = DB.settings || {};

  if (isFutureMonth) {
    toast(`${mo} ${yr} is not currently due for session ${sess}!`, 'warning');
    return;
  }

  if (!dueList.length) {
    toast('No outstanding dues to print for the selected filter!', 'warning');
    return;
  }

  const totalDue = dueList.reduce((a, r) => a + r.totalAmount, 0);
  const studentCount = dueList.length;
  const rows = dueList.map((r, i) => {
    const arrearsText = formatStudentPreviousArrearsRows(r.previousArrears, false);

    const breakdownText = (r.breakdown && r.breakdown.length > 0)
      ? `<div style="font-size:11px;line-height:1.4">
          ${r.breakdown.map(it => `<div>• <strong>${it.category}</strong>: ${it.period} — ₹${Number(it.amount).toLocaleString('en-IN')}</div>`).join('')}
        </div>`
      : `<span style="color:#888;font-size:11px">No Current Dues</span>`;

    return `<tr>
      <td style="text-align:center;vertical-align:middle">${i + 1}</td>
      <td style="text-align:center;vertical-align:middle;white-space:nowrap">${r.admno}</td>
      <td style="text-align:left;vertical-align:middle"><strong>${r.name}</strong></td>
      <td style="text-align:left;vertical-align:middle;white-space:nowrap">${clL(r.cls)}${r.sec ? ' (' + r.sec + ')' : ''}</td>
      <td style="text-align:left;vertical-align:middle">${r.father}</td>
      <td style="text-align:left;vertical-align:middle;white-space:nowrap">${r.phone}</td>
      <td style="text-align:left;vertical-align:middle">${arrearsText}</td>
      <td style="text-align:left;vertical-align:middle">${breakdownText}</td>
      <td style="font-weight:700;color:#c0392b;text-align:right;vertical-align:middle;white-space:nowrap">₹${Number(r.totalAmount).toLocaleString('en-IN')}</td>
    </tr>`;
  }).join('');

  const filterNoticeTitle = viewType === 'session'
    ? `Fee Due Reminder Notice — Academic Session ${sess} (Full Session)`
    : `Fee Due Reminder Notice — ${mo} ${yr}`;

  const html = `<!DOCTYPE html><html><head><title>Fee Due Reminder List</title>
  <style>body{font-family:Arial,sans-serif;margin:20px;font-size:12px}table{width:100%;border-collapse:collapse}th{background:#c0392b;color:#fff;padding:7px 10px;text-align:left;font-size:11px}td{padding:6px 10px;border-bottom:1px solid #eee;vertical-align:top}tr:nth-child(even){background:#fafafa}.hdr{text-align:center;margin-bottom:14px;border-bottom:2px solid #c0392b;padding-bottom:10px}.total-row{background:#fdecea;font-weight:700}@media print{body{margin:0}}</style>
  </head><body>
  <div class="hdr">
    <div style="font-size:16px;font-weight:700;color:#c0392b">${s.schoolName || 'School Management System'}</div>
    <div style="font-size:11px;color:#666">${s.schoolAddr || ''} | Phone: ${s.schoolPhone || ''}</div>
    <div style="font-size:13px;font-weight:600;margin-top:5px">${filterNoticeTitle}</div>
    <div style="font-size:11px;color:#666">${clLabel} | View: ${viewType === 'session' ? 'Full Session' : 'Specific Month'} | Total Outstanding: ₹${totalDue.toLocaleString('en-IN')} | ${dueList.length} Due Entries (${studentCount} Students)</div>
  </div>
  <table>
    <thead><tr><th style="text-align:center;width:40px">#</th><th style="text-align:center;width:75px">Adm No</th><th style="text-align:left">Student Name</th><th style="text-align:left">Class/Sec</th><th style="text-align:left">Father</th><th style="text-align:left">Phone</th><th style="text-align:left">Previous Arrears</th><th style="text-align:left">Fee Breakdown</th><th style="text-align:right">Total Amount Due</th></tr></thead>
    <tbody>
      ${rows}
      <tr class="total-row"><td colspan="8" style="text-align:right;padding:8px 10px">Total Outstanding Balance:</td><td style="text-align:right">₹${totalDue.toLocaleString('en-IN')}</td></tr>
    </tbody>
  </table>
  <div style="margin-top:20px;display:flex;justify-content:space-between;font-size:11px;color:#666;border-top:1px solid #eee;padding-top:8px">
    <span>Authorized Signatory: ${s.principalName || ''}</span>
    <span>Date Generated: ${new Date().toLocaleDateString('en-IN')}</span>
  </div>
  </body></html>`;

  if (isEl) window.electronAPI.printContent(html);
  else { const w = window.open('','_blank'); w.document.write(html); w.document.close(); }
}

// 9. EXPENSE MANAGEMENT (UI Removed as requested; data preserved in DB.expenses)
// ============================================================

// ============================================================
// 10. REPORTS & EXPORTS
// ============================================================

// ============================================================
// 10. FINANCIAL & COLLECTION REPORTS MODULE (REFINED & FULLY FUNCTIONAL)
// ============================================================

let _finActiveSession = null;
let _finChartMode = 'session';
let _finCachedTransactions = null;

function renderFinancialReportsPage(targetSession = null) {
  ensurePerformanceIndices();
  const s = DB.settings || {};
  const curSess = targetSession || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  _finActiveSession = curSess;

  // 1. Session Dropdown in header
  const sessSel = document.getElementById('fin_sess_select');
  if (sessSel) {
    const allSess = (DB.sessions || []).map(x => x.name || x);
    if (!allSess.includes(curSess)) allSess.unshift(curSess);
    sessSel.innerHTML = allSess.map(sn => `<option value="${sn}" ${sn === curSess ? 'selected' : ''}>Session ${sn} ▾</option>`).join('');
  }

  // 2. Principal Tag
  const princTag = document.getElementById('fin_principal_tag');
  if (princTag) {
    princTag.textContent = `Principal: ${s.principalName || 'Tanmay Soni'}`;
  }

  // 3. Compute Financial Totals
  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => {
    if (!tx.session && !tx._normSession) return true;
    return tx.session === curSess || tx._normSession === curSess;
  });

  // A. Collected Amount
  let collectedAmt = 0;
  sessionTx.forEach(tx => {
    collectedAmt += Number(tx.amount) || 0;
  });

  // B. Pending Dues
  const pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const pendingAmt = pendingRows.reduce((sum, r) => sum + r.amount, 0);

  // C. Total Expected
  const totalExpected = collectedAmt + pendingAmt;

  // D. Discount Given
  let discountGiven = 0;
  let discountReceiptsCount = 0;
  sessionTx.forEach(tx => {
    let d = Number(tx.discountAmt || tx.discount || 0);
    if (Array.isArray(tx.items)) {
      tx.items.forEach(it => { if (it.discount) d += Number(it.discount) || 0; });
    }
    if (d > 0) {
      discountGiven += d;
      discountReceiptsCount++;
    }
  });

  // E. Collection Rate
  const collectionRate = totalExpected > 0
    ? (collectedAmt / totalExpected * 100).toFixed(1)
    : (collectedAmt > 0 ? '100.0' : '0.0');

  // Update 5 KPI Cards DOM with clean, accurate, non-misleading labels
  const elCol = document.getElementById('fin_kpi_val_collected');
  if (elCol) elCol.textContent = '₹' + collectedAmt.toLocaleString('en-IN');
  const elSubCol = document.getElementById('fin_kpi_sub_collected');
  if (elSubCol) {
    elSubCol.textContent = sessionTx.length > 0
      ? `Total valid collections (${sessionTx.length.toLocaleString('en-IN')} receipts)`
      : 'Total valid collections';
  }

  const elPen = document.getElementById('fin_kpi_val_pending');
  if (elPen) elPen.textContent = '₹' + pendingAmt.toLocaleString('en-IN');
  const elSubPen = document.getElementById('fin_kpi_sub_pending');
  if (elSubPen) {
    elSubPen.textContent = 'Outstanding balance';
  }

  const elExp = document.getElementById('fin_kpi_val_expected');
  if (elExp) elExp.textContent = '₹' + totalExpected.toLocaleString('en-IN');
  const elSubExp = document.getElementById('fin_kpi_sub_expected');
  if (elSubExp) elSubExp.textContent = `Current Academic Session (${curSess})`;

  const elDisc = document.getElementById('fin_kpi_val_discount');
  if (elDisc) elDisc.textContent = '₹' + discountGiven.toLocaleString('en-IN');
  const elSubDisc = document.getElementById('fin_kpi_sub_discount');
  if (elSubDisc) {
    elSubDisc.textContent = discountReceiptsCount > 0
      ? `Approved across ${discountReceiptsCount.toLocaleString('en-IN')} receipts`
      : 'Approved discounts';
  }

  const elRate = document.getElementById('fin_kpi_val_rate');
  if (elRate) elRate.textContent = `${collectionRate}%`;
  const elSubRate = document.getElementById('fin_kpi_sub_rate');
  if (elSubRate) {
    elSubRate.textContent = 'Realized vs expected';
  }

  // 4. Render Middle Row Charts
  renderFinBarChart(curSess, _finChartMode, sessionTx);
  renderFinDonutChart(collectedAmt, pendingAmt, totalExpected, collectionRate);

  // 5. Render Bottom Row
  renderFinRecentCollections(sessionTx);
  renderFinTopClasses(curSess, pendingRows);
}

function changeFinSession(newSess) {
  _finActiveSession = newSess;
  renderFinancialReportsPage(newSess);
}

function renderFinBarChartMode(mode) {
  _finChartMode = mode;
  const curSess = _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  renderFinBarChart(curSess, mode);
}

// ------------------------------------------------------------
// PROBLEM 1: DYNAMIC SCALE & ACCURATE RUPEE MONTHLY BAR CHART
// ------------------------------------------------------------
function renderFinBarChart(curSess, mode = 'session', precomputedTx = null) {
  const container = document.getElementById('fin_bar_chart_container');
  if (!container) return;

  const titleEl = document.getElementById('fin_chart_title');
  if (titleEl) {
    titleEl.textContent = mode === 'all'
      ? 'Monthly Collection (Full History)'
      : `Monthly Collection (Session ${curSess})`;
  }

  const ACADEMIC_MONTHS = ['April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December', 'January', 'February', 'March'];
  const shortMonths = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];

  const monthlyData = {};
  ACADEMIC_MONTHS.forEach(m => { monthlyData[m] = { amount: 0, count: 0 }; });

  const allTx = getValidPaymentTransactions();
  const txToUse = mode === 'all'
    ? allTx
    : (precomputedTx || allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess));

  txToUse.forEach(tx => {
    const amt = Number(tx.amount) || 0;
    let targetMonth = null;
    if (Array.isArray(tx.items) && tx.items.length > 0) {
      targetMonth = tx.items[0].month;
    }
    if (!targetMonth && tx.period) {
      ACADEMIC_MONTHS.forEach(m => { if (tx.period.includes(m)) targetMonth = m; });
    }
    if (!targetMonth && tx.date) {
      const parts = tx.date.split('-');
      if (parts.length >= 2) {
        const mNum = parseInt(parts[1], 10);
        if (!isNaN(mNum) && mNum >= 1 && mNum <= 12) {
          targetMonth = SYS_MONTHS[mNum - 1];
        }
      }
    }
    if (targetMonth && monthlyData[targetMonth]) {
      monthlyData[targetMonth].amount += amt;
      monthlyData[targetMonth].count++;
    }
  });

  // Calculate dynamic readable scale based on actual peak data
  let maxMonthly = 0;
  ACADEMIC_MONTHS.forEach(m => {
    if (monthlyData[m].amount > maxMonthly) maxMonthly = monthlyData[m].amount;
  });

  let scaleMax = 10000;
  let numTicks = 5;

  if (maxMonthly <= 0) {
    scaleMax = 10000;
    numTicks = 5;
  } else if (maxMonthly <= 10000) {
    scaleMax = Math.max(2000, Math.ceil(maxMonthly / 2000) * 2000);
    numTicks = Math.min(5, Math.max(2, Math.round(scaleMax / 2000)));
  } else if (maxMonthly <= 25000) {
    scaleMax = Math.ceil(maxMonthly / 5000) * 5000;
    numTicks = 5;
  } else if (maxMonthly <= 50000) {
    scaleMax = Math.ceil(maxMonthly / 10000) * 10000;
    numTicks = 5;
  } else if (maxMonthly <= 100000) {
    scaleMax = Math.ceil(maxMonthly / 20000) * 20000;
    numTicks = 5;
  } else if (maxMonthly <= 250000) {
    scaleMax = Math.ceil(maxMonthly / 50000) * 50000;
    numTicks = 5;
  } else if (maxMonthly <= 500000) {
    scaleMax = Math.ceil(maxMonthly / 100000) * 100000;
    numTicks = 5;
  } else {
    scaleMax = Math.ceil(maxMonthly / 100000) * 100000;
    numTicks = 5;
  }

  // Format axis tick labels in Indian currency
  const tickStep = scaleMax / numTicks;
  const lakhHasDec = (tickStep >= 100000 && (tickStep % 100000 !== 0));
  const kHasDec = (tickStep < 100000 && tickStep >= 1000 && (tickStep % 1000 !== 0));

  function formatAxisTick(val) {
    if (val === 0) return '₹0';
    if (val >= 100000) {
      const l = val / 100000;
      return (lakhHasDec || !Number.isInteger(l)) ? `₹${l.toFixed(1)}L` : `₹${l}L`;
    }
    if (val >= 1000) {
      const k = val / 1000;
      return (kHasDec || !Number.isInteger(k)) ? `₹${k.toFixed(1)}k` : `₹${k}k`;
    }
    return `₹${val}`;
  }

  // Format bar value labels displayed directly above bars
  function formatBarTopLabel(amt) {
    if (!amt || amt <= 0) return '₹0';
    if (amt >= 100000) {
      const l = amt / 100000;
      return `₹${l.toFixed(2)}L`;
    }
    if (amt >= 1000) {
      const k = amt / 1000;
      return `₹${k.toFixed(1)}k`;
    }
    return `₹${amt.toLocaleString('en-IN')}`;
  }

  // SVG Chart Geometry
  const contW = (container && container.clientWidth) ? container.clientWidth : 0;
  const svgW = contW > 320 ? contW : 560;
  const svgH = 185;
  const padL = 44;
  const padR = 12;
  const padT = 18;
  const padB = 22;
  const chartW = svgW - padL - padR;
  const chartH = svgH - padT - padB;

  let svg = `<svg viewBox="0 0 ${svgW} ${svgH}" width="100%" height="100%" style="overflow:visible;font-family:inherit">`;

  // Purple gradient definitions
  svg += `<defs>
    <linearGradient id="finBarGradient" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#8B5CF6" />
      <stop offset="100%" stop-color="#6D28D9" />
    </linearGradient>
    <linearGradient id="finBarGradientHover" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#A78BFA" />
      <stop offset="100%" stop-color="#7C3AED" />
    </linearGradient>
  </defs>`;

  // Vertical Y-Axis Line
  svg += `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + chartH}" stroke="#CBD5E1" stroke-width="1" shape-rendering="crispEdges" />`;

  // Horizontal Grid Lines & Y-axis labels
  for (let i = 0; i <= numTicks; i++) {
    const tickVal = (scaleMax / numTicks) * (numTicks - i);
    const y = padT + (chartH / numTicks) * i;
    const label = formatAxisTick(tickVal);

    svg += `<line x1="${padL}" y1="${y}" x2="${svgW - padR}" y2="${y}" stroke="${i === numTicks ? '#CBD5E1' : '#E2DDF0'}" stroke-width="1" shape-rendering="crispEdges" />`;
    svg += `<text x="${padL - 8}" y="${y + 3.5}" text-anchor="end" font-size="10" fill="#64748B" font-weight="600">${label}</text>`;
  }

  // 12 Vertical Bars (April - March)
  const slotW = chartW / 12;
  const barGap = Math.max(6, Math.min(12, Math.round(slotW * 0.18)));
  const barW = Math.max(26, Math.min(52, Math.round(slotW - barGap)));

  ACADEMIC_MONTHS.forEach((m, idx) => {
    const d = monthlyData[m];
    const amt = d.amount;
    const barH = amt > 0 ? Math.max(4, (amt / scaleMax) * chartH) : 0;
    const x = padL + idx * slotW + (slotW - barW) / 2;
    const y = padT + (chartH - barH);
    const shortM = shortMonths[idx];
    const topLabel = formatBarTopLabel(amt);

    // Only render actual bar rectangle when amount > 0 (prevents zero months from looking like collections)
    if (barH > 0) {
      svg += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="5" ry="5" fill="url(#finBarGradient)" style="cursor:pointer;transition:all 0.15s ease" onmouseover="this.setAttribute('fill','url(#finBarGradientHover)');showFinTooltip(event, '${m}', ${amt}, ${d.count})" onmouseout="this.setAttribute('fill','url(#finBarGradient)');hideFinTooltip()" onclick="openFinMonthTransactions('${m}')" />`;
    }

    // Top value text (exact rupee formatting, dark text at baseline for zero-collection months)
    const labelY = barH > 0 ? (y - 5) : (padT + chartH - 4);
    svg += `<text x="${x + barW / 2}" y="${labelY}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#0F172A">${topLabel}</text>`;

    // X-axis month label
    svg += `<text x="${x + barW / 2}" y="${svgH - 6}" text-anchor="middle" font-size="11" fill="#64748B" font-weight="600">${shortM}</text>`;
  });

  svg += `</svg>`;
  container.innerHTML = svg;

  // Responsive resize observer to re-render chart when container width expands or shrinks
  if (typeof ResizeObserver !== 'undefined' && container && !container._hasFinResizeObs) {
    container._hasFinResizeObs = true;
    let lastW = contW;
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const curW = Math.round(entry.contentRect.width);
        if (curW > 320 && Math.abs(curW - lastW) > 10) {
          lastW = curW;
          renderFinBarChart(curSess, mode, precomputedTx);
        }
      }
    });
    ro.observe(container);
  }
}

function renderFinDonutChart(collectedAmt, pendingAmt, totalExpected, collectionRate) {
  const svgEl = document.getElementById('fin_donut_svg');
  if (!svgEl) return;

  const r = 48;
  const circ = 2 * Math.PI * r;
  const rateNum = parseFloat(collectionRate) || 0;
  const dash = Math.min(circ, Math.max(0, (rateNum / 100) * circ));
  const hasProgress = dash > 0.1;

  svgEl.setAttribute('width', '130');
  svgEl.setAttribute('height', '130');
  svgEl.setAttribute('viewBox', '0 0 130 130');
  svgEl.innerHTML = `
    <circle cx="65" cy="65" r="${r}" fill="none" stroke="#DDD6FE" stroke-width="14" />
    <circle cx="65" cy="65" r="${r}" fill="none" stroke="${hasProgress ? '#7C3AED' : 'none'}" stroke-width="14" stroke-dasharray="${dash} ${circ}" stroke-linecap="round" transform="rotate(-90 65 65)" style="transition:stroke-dasharray 0.5s ease" />
    <text x="65" y="62" text-anchor="middle" font-size="20" font-weight="800" fill="#0F172A" font-family="inherit">${collectionRate}%</text>
    <text x="65" y="78" text-anchor="middle" font-size="11" font-weight="600" fill="#64748B" font-family="inherit">Collected</text>
  `;

  const legCol = document.getElementById('fin_legend_collected');
  if (legCol) legCol.textContent = '₹' + Number(collectedAmt || 0).toLocaleString('en-IN');

  const legPen = document.getElementById('fin_legend_pending');
  if (legPen) legPen.textContent = '₹' + Number(pendingAmt || 0).toLocaleString('en-IN');

  const legExp = document.getElementById('fin_legend_expected');
  if (legExp) legExp.textContent = '₹' + Number(totalExpected || 0).toLocaleString('en-IN');
}

function renderFinRecentCollections(sessionTx) {
  const tbody = document.getElementById('fin_recent_table_body');
  if (!tbody) return;

  const allTx = getValidPaymentTransactions();
  const listToUse = (sessionTx && sessionTx.length > 0) ? sessionTx : allTx;
  const top3 = listToUse.slice(0, 3);

  if (top3.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:16px;color:#94A3B8;font-size:11.5px">No recent transactions recorded</td></tr>';
    return;
  }

  tbody.innerHTML = top3.map((tx, idx) => {
    const isOnline = (tx.mode || '').includes('UPI') || (tx.mode || '').includes('Online') || (tx.mode || '').includes('Bank') || (tx.mode || '').includes('Transfer');
    const isCash = (tx.mode || '').includes('Cash') || !tx.mode;
    const badgeCls = isCash ? 'fin-badge-cash' : (isOnline ? 'fin-badge-online' : 'fin-badge-other');
    const modeLabel = isOnline ? 'Online / UPI' : (isCash ? 'Cash' : (tx.mode || 'Other'));

    const clsFormatted = String(tx.cls || '').startsWith('Class ') ? tx.cls : clL(tx.cls);
    const secFormatted = tx.section ? ' (' + escapeHtml(tx.section) + ')' : '';

    return `
      <tr>
        <td style="text-align:center;color:#64748B;font-weight:600">${idx + 1}</td>
        <td><a href="javascript:void(0)" class="fin-receipt-link" onclick="openReceiptFromFin('${escapeHtml(tx.receiptNo)}', ${tx.studentId})">${escapeHtml(tx.receiptNo)}</a></td>
        <td style="font-weight:600;color:var(--txt-heading, #1F2937);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(tx.studentName)}</td>
        <td style="color:var(--txt, #4B5563);white-space:nowrap">${clsFormatted}${secFormatted}</td>
        <td style="color:#64748B;white-space:nowrap">${escapeHtml(tx.date || '–')}</td>
        <td style="text-align:left;font-weight:700;color:var(--txt-heading, #0F172A);white-space:nowrap">₹${Number(tx.amount).toLocaleString('en-IN')}</td>
        <td style="text-align:center"><span class="${badgeCls}">${escapeHtml(modeLabel)}</span></td>
      </tr>
    `;
  }).join('');
}

// ------------------------------------------------------------
// PROBLEM 4: TOP OUTSTANDING CLASSES & CLASS-WISE REPORT
// ------------------------------------------------------------
function renderFinTopClasses(curSess, precomputedPending = null) {
  const container = document.getElementById('fin_top_classes_list');
  if (!container) return;

  const pendingRows = precomputedPending || getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const classDues = {};

  pendingRows.forEach(r => {
    const c = r.cls || '–';
    classDues[c] = (classDues[c] || 0) + (Number(r.amount) || 0);
  });

  const sorted = Object.entries(classDues).sort((a, b) => b[1] - a[1]);
  const top5 = sorted.slice(0, 5);
  const maxDue = top5.length > 0 ? top5[0][1] : 1;

  if (top5.length === 0) {
    container.innerHTML = '<div style="text-align:center;color:#94A3B8;padding:16px;font-size:11.5px">No outstanding class dues</div>';
    return;
  }

  container.innerHTML = top5.map(([cls, due]) => {
    const className = String(cls).startsWith('Class ') ? cls : clL(cls);
    const pct = (maxDue > 0 && due > 0) ? Math.max(8, Math.min(100, Math.round((due / maxDue) * 100))) : 0;
    return `
      <div class="fin-class-due-row" onclick="openClassWiseCollectionModal()" title="Click to view Class-wise Collection & Dues Report">
        <div class="fin-class-due-name">${className}</div>
        <div class="fin-class-due-bar-wrap">
          <div class="fin-class-due-bar-fill" style="width: ${pct}%"></div>
        </div>
        <div class="fin-class-due-amt">₹${due.toLocaleString('en-IN')}</div>
      </div>
    `;
  }).join('');
}

let _curCodClass = '';
let _curCodSection = '';
let _curCodStudents = [];

function openClassOutstandingModal(targetClass = null) {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  const classes = CLASSES || ['NC', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];

  let selectedClass = targetClass;
  if (!selectedClass) {
    const pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
    const classDues = {};
    pendingRows.forEach(r => {
      const c = r.cls || '–';
      classDues[c] = (classDues[c] || 0) + (Number(r.amount) || 0);
    });
    const sorted = Object.entries(classDues).sort((a, b) => b[1] - a[1]);
    selectedClass = (sorted.length > 0 && sorted[0][1] > 0) ? sorted[0][0] : classes[0];
  }
  _curCodClass = selectedClass;
  _curCodSection = '';

  const clsSel = document.getElementById('cod_class_filter');
  if (clsSel) {
    clsSel.innerHTML = classes.map(c => `<option value="${c}" ${c === selectedClass ? 'selected' : ''}>${clL(c)}</option>`).join('');
  }

  updateCodSectionsDropdown(selectedClass);
  renderClassOutstandingData();
  openM('modalClassOutstandingDues');
}

function updateCodSectionsDropdown(cls) {
  const secSel = document.getElementById('cod_section_filter');
  if (!secSel) return;

  const students = (DB.students || []).filter(s => s.cls === cls && s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni');
  const sections = Array.from(new Set(students.map(s => s.section).filter(Boolean))).sort();

  secSel.innerHTML = '<option value="">All Sections</option>' + sections.map(sec => `<option value="${sec}">Section ${sec}</option>`).join('');
}

function onCodClassFilterChange(cls) {
  _curCodClass = cls;
  _curCodSection = '';
  updateCodSectionsDropdown(cls);
  renderClassOutstandingData();
}

function onCodSectionFilterChange(sec) {
  _curCodSection = sec;
  renderClassOutstandingData();
}

function getStudentTotalDues(studentId, curSess = null) {
  const st = typeof studentId === 'object' ? studentId : (_idxStudentById ? _idxStudentById.get(studentId) : (DB.students || []).find(x => x.id === studentId));
  if (!st) return 0;
  const sess = curSess || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const prev = typeof calcStudentPreviousArrears === 'function' ? calcStudentPreviousArrears(st, sess) : 0;
  const curr = typeof calcStudentCurrentSessionDue === 'function' ? calcStudentCurrentSessionDue(st, sess) : 0;
  return Math.max(0, (Number(prev) || 0) + (Number(curr) || 0));
}

function renderClassOutstandingData() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  const cls = _curCodClass;
  const sec = _curCodSection;

  const titleEl = document.getElementById('cod_modal_title');
  if (titleEl) {
    titleEl.textContent = `Class Outstanding Dues & Defaulters – ${clL(cls)} (Session ${curSess})`;
  }

  const classStudents = (DB.students || []).filter(st => {
    if (st.cls !== cls) return false;
    if (sec && st.section !== sec) return false;
    return st.status !== 'Inactive' && st.status !== 'Left School' && st.status !== 'Alumni';
  });

  // Pre-index pending dues for high performance
  const sessionPendingList = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const pendingByStudent = new Map();
  sessionPendingList.forEach(r => {
    if (r.studentId) {
      pendingByStudent.set(r.studentId, (pendingByStudent.get(r.studentId) || 0) + (Number(r.amount) || 0));
    }
  });

  const allTx = getValidPaymentTransactions();
  const studentRows = [];
  let totalClassExpected = 0;
  let totalClassCollected = 0;
  let totalClassPending = 0;

  classStudents.forEach(st => {
    const studentDues = pendingByStudent.has(st.id) ? (pendingByStudent.get(st.id) || 0) : getStudentTotalDues(st.id, curSess);
    const paidList = _idxPaymentsByStudent ? (_idxPaymentsByStudent.get(st.id) || []) : (allTx.filter(t => t.studentId === st.id));
    const paidAmt = paidList.reduce((sum, p) => sum + (p.reversed ? 0 : (Number(p.amount) || 0)), 0);
    const totalFee = paidAmt + studentDues;

    totalClassExpected += totalFee;
    totalClassCollected += paidAmt;
    totalClassPending += studentDues;

    studentRows.push({
      id: st.id,
      admno: st.admno || '–',
      name: st.name,
      section: st.section || 'A',
      fatherName: st.fatherName || '–',
      totalFee: totalFee,
      paidAmt: paidAmt,
      pendingDue: studentDues
    });
  });

  studentRows.sort((a, b) => b.pendingDue - a.pendingDue);
  _curCodStudents = studentRows;

  const dueStudentsCount = studentRows.filter(r => r.pendingDue > 0).length;

  const elSumCls = document.getElementById('cod_sum_class');
  if (elSumCls) elSumCls.textContent = clL(cls) + (sec ? ' (' + sec + ')' : '');

  const elSumTot = document.getElementById('cod_sum_total_students');
  if (elSumTot) elSumTot.textContent = classStudents.length.toString();

  const elSumDue = document.getElementById('cod_sum_due_students');
  if (elSumDue) elSumDue.textContent = dueStudentsCount.toString();

  const elSumExp = document.getElementById('cod_sum_expected');
  if (elSumExp) elSumExp.textContent = '₹' + totalClassExpected.toLocaleString('en-IN');

  const elSumCol = document.getElementById('cod_sum_collected');
  if (elSumCol) elSumCol.textContent = '₹' + totalClassCollected.toLocaleString('en-IN');

  const elSumPen = document.getElementById('cod_sum_pending');
  if (elSumPen) elSumPen.textContent = '₹' + totalClassPending.toLocaleString('en-IN');

  const badge = document.getElementById('cod_badge_count');
  if (badge) badge.textContent = `${dueStudentsCount} Students with Dues`;

  const tbody = document.getElementById('cod_table_body');
  if (tbody) {
    if (studentRows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:24px;color:#94A3B8">No students enrolled in this class/section</td></tr>';
    } else {
      tbody.innerHTML = studentRows.map((r, idx) => `
        <tr>
          <td style="text-align:center;color:#64748B">${idx + 1}</td>
          <td style="text-align:center"><span class="chip cb2">${escapeHtml(r.admno)}</span></td>
          <td style="text-align:left"><strong style="cursor:pointer;color:#7C3AED" onclick="closeM('modalClassOutstandingDues');openProfile(${r.id})" title="Click to view profile">${escapeHtml(r.name)}</strong></td>
          <td style="text-align:center">${escapeHtml(r.section)}</td>
          <td style="text-align:left;color:#64748B">${escapeHtml(r.fatherName)}</td>
          <td style="text-align:center">₹${r.totalFee.toLocaleString('en-IN')}</td>
          <td style="text-align:center;color:#16A34A;font-weight:600">₹${r.paidAmt.toLocaleString('en-IN')}</td>
          <td style="text-align:center;font-weight:700;color:${r.pendingDue > 0 ? '#DC2626' : '#64748B'}">₹${r.pendingDue.toLocaleString('en-IN')}</td>
        </tr>
      `).join('');
    }
  }

  const tfoot = document.getElementById('cod_table_foot');
  if (tfoot) {
    tfoot.innerHTML = `
      <tr>
        <td colspan="5" style="text-align:center">Class ${clL(cls)} Grand Totals</td>
        <td style="text-align:center">₹${totalClassExpected.toLocaleString('en-IN')}</td>
        <td style="text-align:center;color:#16A34A">₹${totalClassCollected.toLocaleString('en-IN')}</td>
        <td style="text-align:center;color:#DC2626">₹${totalClassPending.toLocaleString('en-IN')}</td>
      </tr>
    `;
  }
}

async function exportClassOutstandingCSV() {
  if (!_curCodStudents || _curCodStudents.length === 0) {
    toast('No class student records to export!', 'warning');
    return;
  }
  const curSess = _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  let csv = 'Admission No,Student Name,Class,Section,Father Name,Total Fee (INR),Amount Paid (INR),Pending Due (INR)\n';
  _curCodStudents.forEach(r => {
    csv += `"${r.admno}","${r.name}","${_curCodClass}","${r.section}","${r.fatherName}",${r.totalFee},${r.paidAmt},${r.pendingDue}\n`;
  });
  await expCSV(`class_${_curCodClass}_outstanding_dues_${curSess}.csv`, csv);
}

function printClassOutstandingReport() {
  if (!_curCodStudents || _curCodStudents.length === 0) {
    const defaultCls = _curCodClass || '12';
    openClassOutstandingModal(defaultCls, _curCodSection || '');
    closeM('modalClassOutstandingDues');
  }
  if (!_curCodStudents || _curCodStudents.length === 0) {
    toast('No class records to print!', 'warning');
    return;
  }
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  const cls = _curCodClass;
  const sec = _curCodSection;

  const totalExp = _curCodStudents.reduce((sum, r) => sum + r.totalFee, 0);
  const totalPaid = _curCodStudents.reduce((sum, r) => sum + r.paidAmt, 0);
  const totalDue = _curCodStudents.reduce((sum, r) => sum + r.pendingDue, 0);
  const dueCount = _curCodStudents.filter(r => r.pendingDue > 0).length;

  const rowsHtml = _curCodStudents.map((r, i) => `
    <tr style="${r.pendingDue > 0 ? 'background:#fff5f5' : ''}">
      <td style="text-align:center">${i + 1}</td>
      <td style="text-align:center">${escapeHtml(r.admno)}</td>
      <td><strong>${escapeHtml(r.name)}</strong></td>
      <td style="text-align:center">${escapeHtml(r.section)}</td>
      <td>${escapeHtml(r.fatherName)}</td>
      <td style="text-align:center">₹${r.totalFee.toLocaleString('en-IN')}</td>
      <td style="text-align:center">₹${r.paidAmt.toLocaleString('en-IN')}</td>
      <td style="text-align:center;font-weight:bold;color:${r.pendingDue > 0 ? '#b91c1c' : '#333'}">₹${r.pendingDue.toLocaleString('en-IN')}</td>
    </tr>
  `).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Class Outstanding Dues - ${clL(cls)}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    body { font-family: Arial, sans-serif; font-size: 11px; margin: 0; padding: 0; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 8px; margin-bottom: 12px; }
    .hdr h1 { margin: 0; font-size: 20px; color: #7c3aed; }
    .hdr p { margin: 3px 0 0; font-size: 11px; color: #555; }
    .summary-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
    .sum-box { border: 1px solid #ddd; border-radius: 6px; padding: 6px 10px; background: #fafafa; text-align: center; }
    .sum-box-due { border-color: #fca5a5; background: #fef2f2; }
    .sum-lbl { font-size: 10px; color: #666; font-weight: bold; }
    .sum-val { font-size: 14px; font-weight: bold; color: #111; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; }
    th { background: #f3e8ff; color: #4c1d95; border: 1px solid #c4b5fd; padding: 6px 8px; text-align: left; font-size: 10.5px; font-weight: bold; }
    td { border: 1px solid #e2e8f0; padding: 5px 8px; }
    tfoot td { background: #ede9fe; font-weight: bold; border-top: 2px solid #7c3aed; }
    .footer { margin-top: 20px; display: flex; justify-content: space-between; border-top: 1px dashed #cbd5e1; padding-top: 10px; font-size: 10px; color: #666; page-break-inside: avoid; }
  </style></head>
  <body>
    <div class="hdr">
      <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
      <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
      <h2 style="font-size:15px;margin:6px 0 0;color:#1e1b4b">Class Outstanding Dues & Defaulter Report: ${clL(cls)}${sec ? ' (Section ' + sec + ')' : ''}</h2>
    </div>

    <div class="summary-grid">
      <div class="sum-box"><div class="sum-lbl">Enrolled Students</div><div class="sum-val">${_curCodStudents.length}</div></div>
      <div class="sum-box sum-box-due"><div class="sum-lbl" style="color:#b91c1c">Defaulters Count</div><div class="sum-val" style="color:#b91c1c">${dueCount}</div></div>
      <div class="sum-box"><div class="sum-lbl">Total Expected</div><div class="sum-val">₹${totalExp.toLocaleString('en-IN')}</div></div>
      <div class="sum-box sum-box-due"><div class="sum-lbl" style="color:#b91c1c">Total Pending Dues</div><div class="sum-val" style="color:#b91c1c">₹${totalDue.toLocaleString('en-IN')}</div></div>
    </div>

    <table>
      <thead>
        <tr>
          <th style="width:35px;text-align:center">#</th>
          <th>Adm. No.</th>
          <th>Student Name</th>
          <th style="width:50px;text-align:center">Sec</th>
          <th>Father Name</th>
          <th style="text-align:center">Total Fee (₹)</th>
          <th style="text-align:center">Paid (₹)</th>
          <th style="text-align:center">Due (₹)</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
      <tfoot>
        <tr>
          <td colspan="5" style="text-align:center">Class ${clL(cls)} Grand Totals</td>
          <td style="text-align:center">₹${totalExp.toLocaleString('en-IN')}</td>
          <td style="text-align:center">₹${totalPaid.toLocaleString('en-IN')}</td>
          <td style="text-align:center;color:#b91c1c">₹${totalDue.toLocaleString('en-IN')}</td>
        </tr>
      </tfoot>
    </table>

    <div class="footer">
      <div>Class-wise Fee Accounts Summary | SHIKSHA – School Management Software</div>
      <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
    </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

function filterPendingByClass(cls) {
  openClassOutstandingModal(cls);
}

function openFinMonthTransactions(monthName) {
  showCollectedDetail();
  setTimeout(() => {
    const moSel = document.getElementById('col_f_month');
    if (moSel) {
      moSel.value = monthName;
      applyCollectedFilters();
    }
  }, 100);
}

function openReceiptFromFin(receiptNo, studentId) {
  if (!receiptNo || receiptNo === '–') return;
  const p = (DB.payments || []).find(x => x.receiptNo === receiptNo);
  if (p) {
    printReceipt(receiptNo);
    return;
  }
  if (studentId) {
    showPaymentHistory(studentId);
  }
}

// Tooltip helpers
function showFinTooltip(evt, month, amount, count) {
  let tip = document.getElementById('fin_chart_tooltip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'fin_chart_tooltip';
    tip.style.cssText = 'position:fixed;background:rgba(15,23,42,0.92);color:#fff;padding:6px 10px;border-radius:6px;font-size:11.5px;pointer-events:none;z-index:99999;box-shadow:0 4px 12px rgba(0,0,0,0.15);white-space:nowrap;backdrop-filter:blur(4px);';
    document.body.appendChild(tip);
  }
  tip.innerHTML = `<strong>${month}</strong>: ₹${amount.toLocaleString('en-IN')} <span style="opacity:0.8">(${count} receipts)</span>`;
  tip.style.display = 'block';
  tip.style.left = (evt.clientX + 10) + 'px';
  tip.style.top = (evt.clientY - 28) + 'px';
}

function hideFinTooltip() {
  const tip = document.getElementById('fin_chart_tooltip');
  if (tip) tip.style.display = 'none';
}

// Global Student Search (Financial Header)
function handleFinSearch(query) {
  const dd = document.getElementById('fin_search_results');
  if (!dd) return;

  const q = (query || '').trim().toLowerCase();
  if (!q) {
    dd.style.display = 'none';
    dd.innerHTML = '';
    return;
  }

  const students = (DB.students || []).filter(s => s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni');
  const matches = students.filter(s => {
    return (s.name && s.name.toLowerCase().includes(q)) ||
           (s.admno && s.admno.toLowerCase().includes(q)) ||
           (s.rollno && String(s.rollno).toLowerCase().includes(q)) ||
           (s.fatherName && s.fatherName.toLowerCase().includes(q));
  }).slice(0, 10);

  if (matches.length === 0) {
    dd.innerHTML = '<div class="fin-search-item" style="color:#94A3B8;cursor:default">No matching students found</div>';
    dd.style.display = 'block';
    return;
  }

  dd.innerHTML = matches.map(s => `
    <div class="fin-search-item" onclick="selectFinSearchStudent(${s.id})">
      <div style="font-weight:600;color:var(--txt-heading, #1E1B4B)">${escapeHtml(s.name)}</div>
      <div style="font-size:11px;color:var(--txt2, #64748B)">Adm: ${escapeHtml(s.admno || '–')} | Class: ${clL(s.cls)} | Father: ${escapeHtml(s.fatherName || '–')}</div>
    </div>
  `).join('');
  dd.style.display = 'block';
}

function selectFinSearchStudent(studentId) {
  const dd = document.getElementById('fin_search_results');
  if (dd) dd.style.display = 'none';
  const inp = document.getElementById('fin_global_search');
  if (inp) inp.value = '';
  showPaymentHistory(studentId);
}

// ------------------------------------------------------------
// 6 REORGANIZED REPORT MODALS (ZERO DUPLICATES)
// ------------------------------------------------------------

// 1. Monthly Collection Report
let _curMonthlyReportRows = [];
function openMonthlyCollectionModal(targetSession = null) {
  const curSess = targetSession || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const titleEl = document.getElementById('mcr_title');
  if (titleEl) titleEl.textContent = `Monthly Collection Summary & Analytics – Session ${curSess}`;

  const ACADEMIC_MONTHS = ['April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December', 'January', 'February', 'March'];
  const monthMap = {};
  const [startY, endY] = curSess.includes('–') ? curSess.split('–') : (curSess.includes('-') ? curSess.split('-') : ['2026', '27']);

  ACADEMIC_MONTHS.forEach((m, idx) => {
    monthMap[m] = {
      month: m,
      receipts: 0,
      cash: 0,
      upi: 0,
      bank: 0,
      gross: 0,
      discount: 0,
      net: 0
    };
  });

  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  sessionTx.forEach(tx => {
    const amt = Number(tx.amount) || 0;
    const mode = tx.mode || 'Cash';
    let targetM = null;

    if (Array.isArray(tx.items) && tx.items.length > 0) targetM = tx.items[0].month;
    if (!targetM && tx.period) {
      ACADEMIC_MONTHS.forEach(m => { if (tx.period.includes(m)) targetM = m; });
    }
    if (!targetM && tx.date) {
      const parts = tx.date.split('-');
      if (parts.length >= 2) targetM = SYS_MONTHS[parseInt(parts[1], 10) - 1];
    }
    if (targetM && monthMap[targetM]) {
      const row = monthMap[targetM];
      row.receipts++;
      if (mode === 'Cash') row.cash += amt;
      else if (mode.includes('UPI') || mode.includes('Online')) row.upi += amt;
      else row.bank += amt;
      row.gross += amt;

      let d = Number(tx.discountAmt || tx.discount || 0);
      if (Array.isArray(tx.items)) tx.items.forEach(it => { if (it.discount) d += Number(it.discount) || 0; });
      row.discount += d;
      row.net += amt;
    }
  });

  const rows = ACADEMIC_MONTHS.map(m => monthMap[m]);
  _curMonthlyReportRows = rows;

  const tbody = document.getElementById('mcr_table_body');
  if (tbody) {
    tbody.innerHTML = rows.map((r, i) => `
      <tr>
        <td style="text-align:center;color:#64748B">${i + 1}</td>
        <td style="font-weight:600;color:var(--txt-heading, #1E1B4B)">${r.month} ${i < 9 ? startY : endY}</td>
        <td style="text-align:center">${r.receipts}</td>
        <td style="text-align:right">₹${r.cash.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${r.upi.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${r.bank.toLocaleString('en-IN')}</td>
        <td style="text-align:right;font-weight:700">₹${r.gross.toLocaleString('en-IN')}</td>
        <td style="text-align:right;color:#D97706">₹${r.discount.toLocaleString('en-IN')}</td>
        <td style="text-align:right;font-weight:700;color:#16A34A">₹${r.net.toLocaleString('en-IN')}</td>
      </tr>
    `).join('');
  }

  // Footer Totals
  const tFoot = document.getElementById('mcr_table_foot');
  if (tFoot) {
    const totRec = rows.reduce((s, r) => s + r.receipts, 0);
    const totCash = rows.reduce((s, r) => s + r.cash, 0);
    const totUpi = rows.reduce((s, r) => s + r.upi, 0);
    const totBank = rows.reduce((s, r) => s + r.bank, 0);
    const totGross = rows.reduce((s, r) => s + r.gross, 0);
    const totDisc = rows.reduce((s, r) => s + r.discount, 0);
    const totNet = rows.reduce((s, r) => s + r.net, 0);

    tFoot.innerHTML = `
      <tr>
        <td colspan="2" style="text-align:center">Grand Total</td>
        <td style="text-align:center">${totRec}</td>
        <td style="text-align:right">₹${totCash.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${totUpi.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${totBank.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${totGross.toLocaleString('en-IN')}</td>
        <td style="text-align:right;color:#D97706">₹${totDisc.toLocaleString('en-IN')}</td>
        <td style="text-align:right;color:#16A34A">₹${totNet.toLocaleString('en-IN')}</td>
      </tr>
    `;
  }

  openM('modalMonthlyCollectionReport');
}

async function exportMonthlyCollectionCSV() {
  if (!_curMonthlyReportRows || _curMonthlyReportRows.length === 0) {
    toast('No monthly collection data to export!', 'warning');
    return;
  }
  let csv = 'Month,Receipts,Cash (INR),UPI (INR),Bank (INR),Gross Total (INR),Discount (INR),Net Realized (INR)\n';
  _curMonthlyReportRows.forEach(r => {
    csv += `"${r.month}",${r.receipts},${r.cash},${r.upi},${r.bank},${r.gross},${r.discount},${r.net}\n`;
  });
  await expCSV(`monthly_collection_report_${_finActiveSession || 'active'}.csv`, csv);
}

function printMonthlyCollectionReport() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  if (!_curMonthlyReportRows || _curMonthlyReportRows.length === 0) {
    openMonthlyCollectionModal(curSess);
    closeM('modalMonthlyCollectionReport');
  }
  if (!_curMonthlyReportRows || _curMonthlyReportRows.length === 0) {
    toast('No monthly collection data available for ' + curSess, 'warning');
    return;
  }

  const rowsHtml = _curMonthlyReportRows.map((r, i) => `
    <tr>
      <td style="text-align:center">${i + 1}</td>
      <td><strong>${r.month}</strong></td>
      <td style="text-align:center">${r.receipts}</td>
      <td style="text-align:right">₹${r.cash.toLocaleString('en-IN')}</td>
      <td style="text-align:right">₹${r.upi.toLocaleString('en-IN')}</td>
      <td style="text-align:right">₹${r.bank.toLocaleString('en-IN')}</td>
      <td style="text-align:right"><strong>₹${r.gross.toLocaleString('en-IN')}</strong></td>
      <td style="text-align:right">₹${r.discount.toLocaleString('en-IN')}</td>
      <td style="text-align:right"><strong>₹${r.net.toLocaleString('en-IN')}</strong></td>
    </tr>
  `).join('');

  const totRec = _curMonthlyReportRows.reduce((sum, r) => sum + r.receipts, 0);
  const totGross = _curMonthlyReportRows.reduce((sum, r) => sum + r.gross, 0);
  const totDisc = _curMonthlyReportRows.reduce((sum, r) => sum + r.discount, 0);
  const totNet = _curMonthlyReportRows.reduce((sum, r) => sum + r.net, 0);

  const html = `
    <!DOCTYPE html><html><head><meta charset="UTF-8"><title>Monthly Collection Report - ${curSess}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm 10mm; }
      * { box-sizing: border-box; }
      html, body { height: 100%; margin: 0; padding: 0; }
      body{font-family:Arial,sans-serif;font-size:11px;margin:0;padding:0;color:#111;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .page-container { min-height: 100%; display: flex; flex-direction: column; }
      .content-wrap { flex: 1 0 auto; }
      .hdr{text-align:center;border-bottom:2px solid #7c3aed;padding-bottom:8px;margin-bottom:12px}
      .hdr h1{margin:0;font-size:20px;color:#7c3aed}
      .hdr p{margin:3px 0 0;font-size:11px;color:#555}
      table{width:100%;border-collapse:collapse;font-size:10.5px;margin-top:10px}
      thead{display:table-header-group}
      tr{page-break-inside:avoid}
      th,td{border:1px solid #cbd5e1;padding:6px 8px}
      th{background:#f3e8ff;color:#4c1d95;font-weight:bold}
      tfoot td{background:#ede9fe;font-weight:bold;border-top:2px solid #7c3aed}
      .sig { margin-top: auto; padding-top: 42px; padding-bottom: 6px; display: flex; justify-content: space-between; padding-left: 20px; padding-right: 20px; page-break-inside: avoid; break-inside: avoid; }
      .sig-line { border-top: 1.5px solid #334155; width: 175px; text-align: center; padding-top: 6px; font-size: 11px; font-weight: bold; color: #1e293b; }
      .footer{margin-top:12px;display:flex;justify-content:space-between;border-top:1px dashed #cbd5e1;padding-top:8px;font-size:10px;color:#666;page-break-inside:avoid;break-inside:avoid}
    </style></head>
    <body>
      <div class="page-container">
        <div class="content-wrap">
          <div class="hdr">
            <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
            <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
            <h2 style="font-size:15px;margin:6px 0 0;color:#1e293b">Monthly Fee Collection Report</h2>
          </div>
          <table>
            <thead>
              <tr>
                <th>#</th><th>Month</th><th>Receipts</th><th>Cash</th><th>UPI / Online</th><th>Bank / Cheque</th><th>Gross Total</th><th>Discount</th><th>Net Amount</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
            <tfoot>
              <tr>
                <td colspan="2" style="text-align:center">Grand Totals</td>
                <td style="text-align:center">${totRec}</td>
                <td colspan="3" style="text-align:center">All Payment Modes</td>
                <td style="text-align:right">₹${totGross.toLocaleString('en-IN')}</td>
                <td style="text-align:right">₹${totDisc.toLocaleString('en-IN')}</td>
                <td style="text-align:right;color:#16a34a">₹${totNet.toLocaleString('en-IN')}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="sig">
          <div class="sig-line">Prepared By</div>
          <div class="sig-line">Accountant</div>
          <div class="sig-line">Principal</div>
        </div>
        <div class="footer">
          <div>Monthly Accounts Summary | SHIKSHA – School Management Software</div>
          <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
        </div>
      </div>
    </body></html>
  `;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// 2. Class-wise Collection Report
let _curClassWiseReportRows = [];
function openClassWiseCollectionModal(targetSession = null) {
  const curSess = targetSession || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const titleEl = document.getElementById('cwcr_title');
  if (titleEl) titleEl.textContent = `Class-wise Collection & Dues Report – Session ${curSess}`;

  const classes = CLASSES || ['NC', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
  const students = (DB.students || []).filter(s => s.status !== 'Inactive' && s.status !== 'Left School' && s.status !== 'Alumni');
  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  const pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const pendingByClass = {};
  pendingRows.forEach(r => {
    const c = r.cls || '–';
    pendingByClass[c] = (pendingByClass[c] || 0) + (Number(r.amount) || 0);
  });

  const collectedByClass = {};
  sessionTx.forEach(tx => {
    const c = tx.cls || '–';
    collectedByClass[c] = (collectedByClass[c] || 0) + (Number(tx.amount) || 0);
  });

  const studentsByClass = {};
  students.forEach(s => {
    const c = s.cls || '–';
    studentsByClass[c] = (studentsByClass[c] || 0) + 1;
  });

  const rows = classes.map(cls => {
    const stCount = studentsByClass[cls] || 0;
    const col = collectedByClass[cls] || 0;
    const due = pendingByClass[cls] || 0;
    const exp = col + due;
    const rate = exp > 0 ? (col / exp * 100).toFixed(1) : (col > 0 ? '100.0' : '0.0');

    return {
      cls,
      students: stCount,
      expected: exp,
      collected: col,
      pending: due,
      rate
    };
  });

  _curClassWiseReportRows = rows;

  const tbody = document.getElementById('cwcr_table_body');
  if (tbody) {
    tbody.innerHTML = rows.map((r, i) => `
      <tr>
        <td style="text-align:center;color:#64748B">${i + 1}</td>
        <td style="font-weight:700;color:var(--txt-heading, #1E1B4B)"><a href="javascript:void(0)" onclick="closeM('modalClassWiseCollectionReport');openClassOutstandingModal('${r.cls}')" style="color:#7C3AED;text-decoration:none">${clL(r.cls)}</a></td>
        <td style="text-align:center">${r.students}</td>
        <td style="text-align:center">₹${r.expected.toLocaleString('en-IN')}</td>
        <td style="text-align:center;font-weight:700;color:#16A34A">₹${r.collected.toLocaleString('en-IN')}</td>
        <td style="text-align:center;font-weight:700;color:${r.pending > 0 ? '#DC2626' : '#64748B'}">₹${r.pending.toLocaleString('en-IN')}</td>
        <td style="text-align:center"><span class="chip ${parseFloat(r.rate) >= 80 ? 'cb1' : 'cb2'}">${r.rate}%</span></td>
        <td style="text-align:center">
          <button class="btn bo bsm" style="font-size:11px;padding:3px 8px" onclick="closeM('modalClassWiseCollectionReport');openClassOutstandingModal('${r.cls}')">Details</button>
        </td>
      </tr>
    `).join('');
  }

  // Footer Totals
  const tFoot = document.getElementById('cwcr_table_foot');
  if (tFoot) {
    const totStudents = rows.reduce((s, r) => s + r.students, 0);
    const totExp = rows.reduce((s, r) => s + r.expected, 0);
    const totCol = rows.reduce((s, r) => s + r.collected, 0);
    const totDue = rows.reduce((s, r) => s + r.pending, 0);
    const totRate = totExp > 0 ? (totCol / totExp * 100).toFixed(1) : '100.0';

    tFoot.innerHTML = `
      <tr>
        <td colspan="2" style="text-align:center">Grand Total</td>
        <td style="text-align:center">${totStudents}</td>
        <td style="text-align:center">₹${totExp.toLocaleString('en-IN')}</td>
        <td style="text-align:center;color:#16A34A">₹${totCol.toLocaleString('en-IN')}</td>
        <td style="text-align:center;color:#DC2626">₹${totDue.toLocaleString('en-IN')}</td>
        <td style="text-align:center">${totRate}%</td>
        <td></td>
      </tr>
    `;
  }

  openM('modalClassWiseCollectionReport');
}

async function exportClassWiseCollectionCSV() {
  if (!_curClassWiseReportRows || _curClassWiseReportRows.length === 0) {
    toast('No class collection data to export!', 'warning');
    return;
  }
  let csv = 'Class,Enrolled Students,Total Expected (INR),Collected (INR),Pending Dues (INR),Collection Rate (%)\n';
  _curClassWiseReportRows.forEach(r => {
    csv += `"${clL(r.cls)}",${r.students},${r.expected},${r.collected},${r.pending},${r.rate}\n`;
  });
  await expCSV(`class_wise_collection_report_${_finActiveSession || 'active'}.csv`, csv);
}

function printClassWiseCollectionReport() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  if (!_curClassWiseReportRows || _curClassWiseReportRows.length === 0) {
    openClassWiseCollectionModal(curSess);
    closeM('modalClassWiseCollectionReport');
  }
  if (!_curClassWiseReportRows || _curClassWiseReportRows.length === 0) {
    toast('No class-wise collection data available for ' + curSess, 'warning');
    return;
  }

  const rowsHtml = _curClassWiseReportRows.map((r, i) => `
    <tr>
      <td style="text-align:center">${i + 1}</td>
      <td><strong>${clL(r.cls)}</strong></td>
      <td style="text-align:center">${r.students}</td>
      <td style="text-align:center">₹${r.expected.toLocaleString('en-IN')}</td>
      <td style="text-align:center"><strong>₹${r.collected.toLocaleString('en-IN')}</strong></td>
      <td style="text-align:center;color:#dc2626">₹${r.pending.toLocaleString('en-IN')}</td>
      <td style="text-align:center">${r.rate}%</td>
    </tr>
  `).join('');

  const totExp = _curClassWiseReportRows.reduce((sum, r) => sum + r.expected, 0);
  const totCol = _curClassWiseReportRows.reduce((sum, r) => sum + r.collected, 0);
  const totDue = _curClassWiseReportRows.reduce((sum, r) => sum + r.pending, 0);
  const totRate = totExp > 0 ? (totCol / totExp * 100).toFixed(1) : '100.0';

  const html = `
    <!DOCTYPE html><html><head><meta charset="UTF-8"><title>Class-wise Collection Report - ${curSess}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm 10mm; }
      * { box-sizing: border-box; }
      html, body { height: 100%; margin: 0; padding: 0; }
      body{font-family:Arial,sans-serif;font-size:11px;margin:0;padding:0;color:#111;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .page-container { min-height: 100%; display: flex; flex-direction: column; }
      .content-wrap { flex: 1 0 auto; }
      .hdr{text-align:center;border-bottom:2px solid #7c3aed;padding-bottom:8px;margin-bottom:12px}
      .hdr h1{margin:0;font-size:20px;color:#7c3aed}
      .hdr p{margin:3px 0 0;font-size:11px;color:#555}
      table{width:100%;border-collapse:collapse;font-size:10.5px;margin-top:10px}
      thead{display:table-header-group}
      tr{page-break-inside:avoid}
      th,td{border:1px solid #cbd5e1;padding:6px 8px}
      th{background:#f3e8ff;color:#4c1d95;font-weight:bold}
      tfoot td{background:#ede9fe;font-weight:bold;border-top:2px solid #7c3aed}
      .sig { margin-top: auto; padding-top: 42px; padding-bottom: 6px; display: flex; justify-content: space-between; padding-left: 20px; padding-right: 20px; page-break-inside: avoid; break-inside: avoid; }
      .sig-line { border-top: 1.5px solid #334155; width: 175px; text-align: center; padding-top: 6px; font-size: 11px; font-weight: bold; color: #1e293b; }
      .footer{margin-top:12px;display:flex;justify-content:space-between;border-top:1px dashed #cbd5e1;padding-top:8px;font-size:10px;color:#666;page-break-inside:avoid;break-inside:avoid}
    </style></head>
    <body>
      <div class="page-container">
        <div class="content-wrap">
          <div class="hdr">
            <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
            <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
            <h2 style="font-size:15px;margin:6px 0 0;color:#1e293b">Class-wise Collection & Dues Report</h2>
          </div>
          <table>
            <thead>
              <tr>
                <th style="text-align:center">#</th><th style="text-align:left">Class</th><th style="text-align:center">Students</th><th style="text-align:center">Total Expected</th><th style="text-align:center">Fee Collected</th><th style="text-align:center">Pending Dues</th><th style="text-align:center">Rate</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
            <tfoot>
              <tr>
                <td colspan="2" style="text-align:center">Grand Totals</td>
                <td style="text-align:center">${_curClassWiseReportRows.reduce((sum, r) => sum + r.students, 0)}</td>
                <td style="text-align:center">₹${totExp.toLocaleString('en-IN')}</td>
                <td style="text-align:center;color:#16a34a">₹${totCol.toLocaleString('en-IN')}</td>
                <td style="text-align:center;color:#dc2626">₹${totDue.toLocaleString('en-IN')}</td>
                <td style="text-align:center">${totRate}%</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="sig">
          <div class="sig-line">Prepared By</div>
          <div class="sig-line">Accountant</div>
          <div class="sig-line">Principal</div>
        </div>
        <div class="footer">
          <div>Class-wise Fee Accounts Summary | SHIKSHA – School Management Software</div>
          <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
        </div>
      </div>
    </body></html>
  `;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// 3. Fee Concession Report
let _curConcessionReportRows = [];
function openFeeConcessionModal(targetSession = null) {
  const curSess = targetSession || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const titleEl = document.getElementById('fcr_title');
  if (titleEl) titleEl.textContent = `Fee Concession & Discount Report – Session ${curSess}`;

  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  const rows = [];
  sessionTx.forEach(tx => {
    let d = Number(tx.discountAmt || tx.discount || 0);
    let reason = tx.discountReason || '';
    if (Array.isArray(tx.items)) {
      tx.items.forEach(it => {
        if (it.discount) d += Number(it.discount) || 0;
        if (it.discountReason && !reason) reason = it.discountReason;
      });
    }

    if (d > 0) {
      rows.push({
        receiptNo: tx.receiptNo,
        date: tx.date || '–',
        studentName: tx.studentName,
        admno: tx.admno || '–',
        cls: tx.cls,
        section: tx.section || 'A',
        gross: (Number(tx.amount) || 0) + d,
        discount: d,
        netPaid: Number(tx.amount) || 0,
        reason: reason || 'Authorized Concession'
      });
    }
  });

  _curConcessionReportRows = rows;

  const tbody = document.getElementById('fcr_table_body');
  if (tbody) {
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;padding:24px;color:#94A3B8">No fee concession or discount records found for this academic session.</td></tr>';
    } else {
      tbody.innerHTML = rows.map((r, i) => `
        <tr>
          <td style="text-align:center;color:#64748B">${i + 1}</td>
          <td><strong style="color:#7C3AED">${escapeHtml(r.receiptNo)}</strong></td>
          <td>${escapeHtml(r.date)}</td>
          <td><strong>${escapeHtml(r.studentName)}</strong></td>
          <td>${clL(r.cls)}${r.section ? ' (' + escapeHtml(r.section) + ')' : ''}</td>
          <td style="text-align:center">₹${r.gross.toLocaleString('en-IN')}</td>
          <td style="text-align:center;font-weight:700;color:#D97706">₹${r.discount.toLocaleString('en-IN')}</td>
          <td style="text-align:center;font-weight:700;color:#16A34A">₹${r.netPaid.toLocaleString('en-IN')}</td>
          <td><span class="chip cb2" style="font-size:10.5px">${escapeHtml(r.reason)}</span></td>
        </tr>
      `).join('');
    }
  }

  // Footer Totals
  const tFoot = document.getElementById('fcr_table_foot');
  if (tFoot) {
    const totGross = rows.reduce((s, r) => s + r.gross, 0);
    const totDisc = rows.reduce((s, r) => s + r.discount, 0);
    const totNet = rows.reduce((s, r) => s + r.netPaid, 0);

    tFoot.innerHTML = `
      <tr>
        <td colspan="5" style="text-align:center">Total Concessions Allowed</td>
        <td style="text-align:center">₹${totGross.toLocaleString('en-IN')}</td>
        <td style="text-align:center;color:#D97706">₹${totDisc.toLocaleString('en-IN')}</td>
        <td style="text-align:center;color:#16A34A">₹${totNet.toLocaleString('en-IN')}</td>
        <td></td>
      </tr>
    `;
  }

  openM('modalFeeConcessionReport');
}

async function exportFeeConcessionCSV() {
  if (!_curConcessionReportRows || _curConcessionReportRows.length === 0) {
    toast('No concession records to export!', 'warning');
    return;
  }
  let csv = 'Receipt No,Date,Student Name,Adm No,Class,Section,Gross Amount,Discount Amount,Net Paid,Reason\n';
  _curConcessionReportRows.forEach(r => {
    csv += `"${r.receiptNo}","${r.date}","${r.studentName}","${r.admno}","${r.cls}","${r.section}",${r.gross},${r.discount},${r.netPaid},"${r.reason}"\n`;
  });
  await expCSV(`fee_concession_report_${_finActiveSession || 'active'}.csv`, csv);
}

function printFeeConcessionReport() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  if (!_curConcessionReportRows || _curConcessionReportRows.length === 0) {
    openFeeConcessionModal(curSess);
    closeM('modalFeeConcessionReport');
  }
  if (!_curConcessionReportRows || _curConcessionReportRows.length === 0) {
    toast('No fee concession records found for ' + curSess, 'warning');
    return;
  }

  const rowsHtml = _curConcessionReportRows.map((r, i) => `
    <tr>
      <td style="text-align:center">${i + 1}</td>
      <td><strong>${r.receiptNo}</strong></td>
      <td>${r.date}</td>
      <td>${r.studentName}</td>
      <td>${clL(r.cls)} (${r.section})</td>
      <td style="text-align:center">₹${r.gross.toLocaleString('en-IN')}</td>
      <td style="text-align:center;color:#d97706"><strong>₹${r.discount.toLocaleString('en-IN')}</strong></td>
      <td style="text-align:center">₹${r.netPaid.toLocaleString('en-IN')}</td>
      <td>${r.reason}</td>
    </tr>
  `).join('');

  const totDisc = _curConcessionReportRows.reduce((sum, r) => sum + r.discount, 0);

  const html = `
    <!DOCTYPE html><html><head><meta charset="UTF-8"><title>Fee Concession Report - ${curSess}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm 10mm; }
      * { box-sizing: border-box; }
      body{font-family:Arial,sans-serif;font-size:11px;margin:0;padding:0;color:#111;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .hdr{text-align:center;border-bottom:2px solid #7c3aed;padding-bottom:8px;margin-bottom:12px}
      .hdr h1{margin:0;font-size:20px;color:#7c3aed}
      .hdr p{margin:3px 0 0;font-size:11px;color:#555}
      table{width:100%;border-collapse:collapse;font-size:10px;margin-top:10px}
      thead{display:table-header-group}
      tr{page-break-inside:avoid}
      th,td{border:1px solid #cbd5e1;padding:6px 7px}
      th{background:#f3e8ff;color:#4c1d95;font-weight:bold}
      tfoot td{background:#ede9fe;font-weight:bold;border-top:2px solid #7c3aed}
      .footer{margin-top:20px;display:flex;justify-content:space-between;border-top:1px dashed #cbd5e1;padding-top:10px;font-size:10px;color:#666;page-break-inside:avoid}
    </style></head>
    <body>
      <div class="hdr">
        <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
        <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
        <h2 style="font-size:15px;margin:6px 0 0;color:#1e293b">Fee Concession & Discount Audit Report</h2>
      </div>
      <table>
        <thead>
          <tr>
            <th style="text-align:center">#</th><th>Receipt #</th><th>Date</th><th>Student Name</th><th>Class</th><th style="text-align:center">Gross</th><th style="text-align:center">Concession</th><th style="text-align:center">Net Paid</th><th>Reason / Approval</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
        <tfoot>
          <tr>
            <td colspan="6" style="text-align:center">Total Concessions Granted (${_curConcessionReportRows.length} Receipts)</td>
            <td style="text-align:center;color:#d97706">₹${totDisc.toLocaleString('en-IN')}</td>
            <td colspan="2"></td>
          </tr>
        </tfoot>
      </table>
      <div class="footer">
        <div>Fee Concessions & Waivers Register | SHIKSHA – School Management Software</div>
        <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
      </div>
    </body></html>
  `;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// 4. Income Summary
function openIncomeSummaryModal(targetSession = null) {
  const curSess = targetSession || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const titleEl = document.getElementById('is_title');
  if (titleEl) titleEl.textContent = `Annual Financial & Income Summary – Session ${curSess}`;

  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);
  
  let totalCollected = 0;
  let modeTotals = { Cash: 0, UPI: 0, Bank: 0, Cheque: 0 };
  let totalDiscounts = 0;

  sessionTx.forEach(tx => {
    const amt = Number(tx.amount) || 0;
    totalCollected += amt;
    const m = tx.mode || 'Cash';
    if (m === 'Cash') modeTotals.Cash += amt;
    else if (m.includes('UPI') || m.includes('Online')) modeTotals.UPI += amt;
    else if (m.includes('Cheque')) modeTotals.Cheque += amt;
    else modeTotals.Bank += amt;

    let d = Number(tx.discountAmt || tx.discount || 0);
    if (Array.isArray(tx.items)) tx.items.forEach(it => { if (it.discount) d += Number(it.discount) || 0; });
    totalDiscounts += d;
  });

  const pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const pendingAmt = pendingRows.reduce((sum, r) => sum + r.amount, 0);
  const totalExpected = totalCollected + pendingAmt;
  const collectionRate = totalExpected > 0 ? (totalCollected / totalExpected * 100).toFixed(1) : '100.0';

  const contentEl = document.getElementById('is_content');
  if (contentEl) {
    contentEl.innerHTML = `
      <!-- Executive KPI Cards -->
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px">
        <div style="background:#EBF9F1;border:1px solid #D1F2DD;border-radius:10px;padding:12px 14px">
          <div style="font-size:11px;font-weight:600;color:#059669">Gross Realized Income</div>
          <div style="font-size:18px;font-weight:800;color:#0F172A;margin-top:2px">₹${totalCollected.toLocaleString('en-IN')}</div>
          <div style="font-size:10.5px;color:#16A34A;margin-top:2px">100% Verified Collections</div>
        </div>
        <div style="background:#EDF5FD;border:1px solid #D6E8FA;border-radius:10px;padding:12px 14px">
          <div style="font-size:11px;font-weight:600;color:#2563EB">Total Outstanding Dues</div>
          <div style="font-size:18px;font-weight:800;color:#0F172A;margin-top:2px">₹${pendingAmt.toLocaleString('en-IN')}</div>
          <div style="font-size:10.5px;color:#DC2626;margin-top:2px">Active Defaulter Balance</div>
        </div>
        <div style="background:#FFF7EC;border:1px solid #FFE7CC;border-radius:10px;padding:12px 14px">
          <div style="font-size:11px;font-weight:600;color:#D97706">Total Concessions Allowed</div>
          <div style="font-size:18px;font-weight:800;color:#0F172A;margin-top:2px">₹${totalDiscounts.toLocaleString('en-IN')}</div>
          <div style="font-size:10.5px;color:#78716C;margin-top:2px">Authorized Fee Waivers</div>
        </div>
        <div style="background:#FDF1F5;border:1px solid #FCDCE6;border-radius:10px;padding:12px 14px">
          <div style="font-size:11px;font-weight:600;color:#DB2777">Collection Efficiency Rate</div>
          <div style="font-size:18px;font-weight:800;color:#0F172A;margin-top:2px">${collectionRate}%</div>
          <div style="font-size:10.5px;color:#16A34A;margin-top:2px">Collected vs Expected</div>
        </div>
      </div>

      <!-- Mode Breakdown -->
      <div style="background:var(--card-bg, #FFFFFF);border:1px solid var(--bdr, #D5C9F5);border-radius:10px;padding:14px 18px">
        <h4 style="margin:0 0 10px 0;font-size:13px;color:var(--txt-heading, #1E1B4B)">Payment Mode Distribution</h4>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px">
          <div>
            <div style="font-size:11.5px;color:#64748B">💵 Cash</div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;margin-top:2px">₹${modeTotals.Cash.toLocaleString('en-IN')}</div>
          </div>
          <div>
            <div style="font-size:11.5px;color:#64748B">📱 UPI / QR</div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;margin-top:2px">₹${modeTotals.UPI.toLocaleString('en-IN')}</div>
          </div>
          <div>
            <div style="font-size:11.5px;color:#64748B">🏦 Bank Transfer</div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;margin-top:2px">₹${modeTotals.Bank.toLocaleString('en-IN')}</div>
          </div>
          <div>
            <div style="font-size:11.5px;color:#64748B">📑 Cheque</div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;margin-top:2px">₹${modeTotals.Cheque.toLocaleString('en-IN')}</div>
          </div>
        </div>
      </div>

      <!-- Institutional Net Statement -->
      <div style="background:#F8F6FC;border:1px solid var(--bdr, #D5C9F5);border-radius:10px;padding:14px 18px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div>
            <div style="font-size:12px;font-weight:700;color:var(--txt-heading, #1E1B4B)">Net Realized Institutional Fee Revenue</div>
            <div style="font-size:11px;color:#64748B">Total receipts verified and banked into school accounts</div>
          </div>
          <div style="font-size:22px;font-weight:800;color:#7C3AED">₹${totalCollected.toLocaleString('en-IN')}</div>
        </div>
      </div>
    `;
  }

  openM('modalIncomeSummary');
}

async function exportIncomeSummaryCSV() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  let totalCollected = 0;
  let cash = 0, upi = 0, bank = 0, cheque = 0;
  sessionTx.forEach(tx => {
    const amt = Number(tx.amount) || 0;
    totalCollected += amt;
    const m = tx.mode || 'Cash';
    if (m === 'Cash') cash += amt;
    else if (m.includes('UPI') || m.includes('Online')) upi += amt;
    else if (m.includes('Cheque')) cheque += amt;
    else bank += amt;
  });

  const pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const pendingAmt = pendingRows.reduce((sum, r) => sum + r.amount, 0);
  const totalExp = totalCollected + pendingAmt;
  const rate = totalExp > 0 ? (totalCollected / totalExp * 100).toFixed(1) : '100.0';

  let csv = 'Metric,Value (INR),Notes\n';
  csv += `"Total Realized Income",${totalCollected},"100% verified collections"\n`;
  csv += `"Pending Dues",${pendingAmt},"Active student dues"\n`;
  csv += `"Total Expected",${totalExp},"Expected revenue"\n`;
  csv += `"Collection Efficiency Rate",${rate}%,"Realized vs expected"\n`;
  csv += `"Cash Collections",${cash},"Cash payment register"\n`;
  csv += `"UPI / Online Collections",${upi},"Digital payments"\n`;
  csv += `"Bank Transfer Collections",${bank},"NEFT / RTGS / Bank"\n`;
  csv += `"Cheque Collections",${cheque},"Cheque deposits"\n`;

  await expCSV(`income_summary_${curSess}.csv`, csv);
}

function printIncomeSummaryReport() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  let totalCollected = 0;
  let cash = 0, upi = 0, bank = 0, cheque = 0;
  sessionTx.forEach(tx => {
    const amt = Number(tx.amount) || 0;
    totalCollected += amt;
    const m = tx.mode || 'Cash';
    if (m === 'Cash') cash += amt;
    else if (m.includes('UPI') || m.includes('Online')) upi += amt;
    else if (m.includes('Cheque')) cheque += amt;
    else bank += amt;
  });

  const pendingRows = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' });
  const pendingAmt = pendingRows.reduce((sum, r) => sum + r.amount, 0);
  const totalExp = totalCollected + pendingAmt;
  const rate = totalExp > 0 ? (totalCollected / totalExp * 100).toFixed(1) : '100.0';

  const html = `
    <!DOCTYPE html><html><head><meta charset="UTF-8"><title>Annual Financial & Income Summary - ${curSess}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm 10mm; }
      * { box-sizing: border-box; }
      html, body { height: 100%; margin: 0; padding: 0; }
      body { font-family: Arial, sans-serif; padding: 0; color: #111; font-size: 11px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .page-container { min-height: 100%; display: flex; flex-direction: column; }
      .content-wrap { flex: 1 0 auto; }
      .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 8px; margin-bottom: 14px; }
      .hdr h1 { margin: 0; font-size: 20px; color: #7c3aed; }
      .hdr p { margin: 3px 0 0; font-size: 11px; color: #555; }
      .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 16px; }
      .kpi-card { border: 1px solid #cbd5e1; padding: 10px; border-radius: 6px; text-align: center; background: #f8fafc; }
      .kpi-val { font-size: 16px; font-weight: bold; margin-top: 2px; }
      table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 14px; }
      th, td { border: 1px solid #cbd5e1; padding: 7px 10px; }
      th { background: #f3e8ff; color: #4c1d95; font-weight: bold; text-align: left; }
      .sig { margin-top: auto; padding-top: 36px; padding-bottom: 4px; display: flex; justify-content: space-between; padding-left: 20px; padding-right: 20px; page-break-inside: avoid; break-inside: avoid; }
      .sig-line { border-top: 1.5px solid #334155; width: 175px; text-align: center; padding-top: 6px; font-size: 11px; font-weight: bold; color: #1e293b; }
    </style></head>
    <body>
      <div class="page-container">
        <div class="content-wrap">
          <div class="hdr">
            <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
            <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
            <h2 style="font-size:15px;margin:6px 0 0;color:#1e293b">Annual Financial & Income Audit Statement</h2>
          </div>

          <div class="kpi-grid">
            <div class="kpi-card"><div>Realized Income</div><div class="kpi-val" style="color:#059669">₹${totalCollected.toLocaleString('en-IN')}</div></div>
            <div class="kpi-card"><div>Outstanding Dues</div><div class="kpi-val" style="color:#dc2626">₹${pendingAmt.toLocaleString('en-IN')}</div></div>
            <div class="kpi-card"><div>Total Expected</div><div class="kpi-val">₹${totalExp.toLocaleString('en-IN')}</div></div>
            <div class="kpi-card"><div>Collection Rate</div><div class="kpi-val" style="color:#7c3aed">${rate}%</div></div>
          </div>

          <table>
            <thead>
              <tr><th>Payment Mode</th><th>Gross Amount Received (₹)</th><th>Share (%)</th></tr>
            </thead>
            <tbody>
              <tr><td>💵 Cash</td><td>₹${cash.toLocaleString('en-IN')}</td><td>${totalCollected > 0 ? (cash / totalCollected * 100).toFixed(1) : 0}%</td></tr>
              <tr><td>📱 UPI / QR / Online</td><td>₹${upi.toLocaleString('en-IN')}</td><td>${totalCollected > 0 ? (upi / totalCollected * 100).toFixed(1) : 0}%</td></tr>
              <tr><td>🏦 Bank Transfer (NEFT/RTGS)</td><td>₹${bank.toLocaleString('en-IN')}</td><td>${totalCollected > 0 ? (bank / totalCollected * 100).toFixed(1) : 0}%</td></tr>
              <tr><td>📑 Cheque / Demand Draft</td><td>₹${cheque.toLocaleString('en-IN')}</td><td>${totalCollected > 0 ? (cheque / totalCollected * 100).toFixed(1) : 0}%</td></tr>
              <tr style="background:#ede9fe;font-weight:bold"><td>Total Realized Institutional Revenue</td><td>₹${totalCollected.toLocaleString('en-IN')}</td><td>100.0%</td></tr>
            </tbody>
          </table>
        </div>

        <div class="sig">
          <div class="sig-line">Prepared By (Accounts)</div>
          <div class="sig-line">Checked & Verified</div>
          <div class="sig-line">Principal Signature</div>
        </div>
        <div class="footer">
          <div>Annual Institutional Revenue Statement | SHIKSHA – School Management Software</div>
          <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
        </div>
      </div>
    </body></html>
  `;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// ------------------------------------------------------------
// PAYMENT MODE SUMMARY (QUICK ACTION 3)
// ------------------------------------------------------------
let _curPaymentModeSummaryRows = [];
let _curPaymentModeSummaryStats = null;

function openPaymentModeSummaryModal(targetSession = null) {
  const curSess = targetSession || _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const titleEl = document.getElementById('pms_title');
  const subEl = document.getElementById('pms_subtitle');
  if (titleEl) titleEl.textContent = `Payment Mode Summary – Session ${curSess}`;
  if (subEl) subEl.textContent = `Collection distribution and volume across all payment channels for Session ${curSess}`;

  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  const modeBuckets = {
    'Cash': { count: 0, amount: 0, type: 'Cash / Offline Desk', badgeCls: 'fin-badge-cash' },
    'Online / UPI': { count: 0, amount: 0, type: 'Digital Instant (UPI/QR)', badgeCls: 'fin-badge-online' },
    'Bank Transfer': { count: 0, amount: 0, type: 'Direct NEFT / IMPS / RTGS', badgeCls: 'fin-badge-other' },
    'Cheque / DD': { count: 0, amount: 0, type: 'Bank Cheque / Demand Draft', badgeCls: 'fin-badge-other' },
    'Other / Waived': { count: 0, amount: 0, type: 'Authorized Waivers / Adjustments', badgeCls: 'fin-badge-other' }
  };

  sessionTx.forEach(tx => {
    const rawMode = (tx.mode || 'Cash').trim();
    const amt = Number(tx.amount) || 0;
    let bucket = 'Cash';
    if (/upi|online|gpay|phonepe|paytm|qr/i.test(rawMode)) bucket = 'Online / UPI';
    else if (/bank|neft|rtgs|imps|transfer/i.test(rawMode)) bucket = 'Bank Transfer';
    else if (/cheque|check|dd/i.test(rawMode)) bucket = 'Cheque / DD';
    else if (/waiv|concession|adjust/i.test(rawMode)) bucket = 'Other / Waived';
    else if (/cash/i.test(rawMode)) bucket = 'Cash';
    else bucket = 'Cash';

    modeBuckets[bucket].count += 1;
    modeBuckets[bucket].amount += amt;
  });

  const totalTxns = sessionTx.length;
  const totalAmount = sessionTx.reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0);

  const rows = Object.entries(modeBuckets).map(([mode, data]) => {
    const share = totalAmount > 0 ? (data.amount / totalAmount * 100) : 0;
    const avg = data.count > 0 ? Math.round(data.amount / data.count) : 0;
    return {
      mode,
      count: data.count,
      amount: data.amount,
      avg,
      share: Number(share.toFixed(1)),
      type: data.type,
      badgeCls: data.badgeCls
    };
  }).filter(r => r.count > 0 || r.mode === 'Cash' || r.mode === 'Online / UPI');

  _curPaymentModeSummaryRows = rows;
  _curPaymentModeSummaryStats = { totalTxns, totalAmount, curSess };

  // Update KPIs
  const totalEl = document.getElementById('pms_kpi_total');
  const txnsEl = document.getElementById('pms_kpi_txns');
  const primEl = document.getElementById('pms_kpi_primary');
  const ratioEl = document.getElementById('pms_kpi_online_ratio');

  if (totalEl) totalEl.textContent = '₹' + totalAmount.toLocaleString('en-IN');
  if (txnsEl) txnsEl.textContent = totalTxns.toLocaleString('en-IN');

  const topMode = [...rows].sort((a, b) => b.amount - a.amount)[0];
  if (primEl) {
    primEl.textContent = topMode ? `${topMode.mode} (${topMode.share}%)` : '–';
  }

  const onlineAmt = (modeBuckets['Online / UPI'].amount || 0) + (modeBuckets['Bank Transfer'].amount || 0);
  const onlineRatio = totalAmount > 0 ? (onlineAmt / totalAmount * 100).toFixed(1) : '0.0';
  if (ratioEl) ratioEl.textContent = `${onlineRatio}% (₹${onlineAmt.toLocaleString('en-IN')})`;

  // Render Table Body
  const tbody = document.getElementById('pms_table_body');
  if (tbody) {
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:24px;color:#94A3B8">No payment records found for this session</td></tr>';
    } else {
      tbody.innerHTML = rows.map((r, i) => `
        <tr>
          <td style="text-align:center;color:#64748B">${i + 1}</td>
          <td style="font-weight:700;color:var(--txt-heading, #1E1B4B)">${escapeHtml(r.mode)}</td>
          <td style="text-align:center;font-weight:600">${r.count.toLocaleString('en-IN')}</td>
          <td style="text-align:right;font-weight:700;color:#16A34A">₹${r.amount.toLocaleString('en-IN')}</td>
          <td style="text-align:right;color:#475569">₹${r.avg.toLocaleString('en-IN')}</td>
          <td style="text-align:center">
            <div style="display:flex;align-items:center;gap:6px;justify-content:center">
              <div style="width:60px;height:7px;background:#E2E8F0;border-radius:4px;overflow:hidden">
                <div style="width:${r.share}%;height:100%;background:#7C3AED;border-radius:4px"></div>
              </div>
              <span style="font-weight:600;font-size:11px;min-width:34px;text-align:right">${r.share}%</span>
            </div>
          </td>
          <td style="text-align:center"><span class="${r.badgeCls}">${r.type}</span></td>
        </tr>
      `).join('');
    }
  }

  const tfoot = document.getElementById('pms_table_foot');
  if (tfoot) {
    tfoot.innerHTML = `
      <tr>
        <td colspan="2" style="text-align:right;padding:8px 12px">Total Realized (${curSess})</td>
        <td style="text-align:center">${totalTxns.toLocaleString('en-IN')}</td>
        <td style="text-align:right;color:#16A34A">₹${totalAmount.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${totalTxns > 0 ? Math.round(totalAmount / totalTxns).toLocaleString('en-IN') : 0}</td>
        <td style="text-align:center">100.0%</td>
        <td style="text-align:center">–</td>
      </tr>
    `;
  }

  openM('modalPaymentModeSummary');
}

function exportPaymentModeSummaryCSV() {
  if (!_curPaymentModeSummaryRows || _curPaymentModeSummaryRows.length === 0) {
    const curSess = _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
    openPaymentModeSummaryModal(curSess);
  }
  const rows = _curPaymentModeSummaryRows || [];
  const curSess = (_curPaymentModeSummaryStats && _curPaymentModeSummaryStats.curSess) || _finActiveSession || '2026–27';
  
  const headers = ['#', 'Payment Mode', 'Transactions Count', 'Total Amount (INR)', 'Average Ticket (INR)', 'Share Percentage', 'Channel Classification'];
  const csvRows = [headers.join(',')];
  rows.forEach((r, idx) => {
    csvRows.push([
      idx + 1,
      `"${r.mode}"`,
      r.count,
      r.amount,
      r.avg,
      `"${r.share}%"`,
      `"${r.type}"`
    ].join(','));
  });

  const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Payment_Mode_Summary_${curSess.replace(/[^a-zA-Z0-9]/g, '_')}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast('Payment Mode Summary CSV exported successfully', 'success');
}

function printPaymentModeSummary() {
  if (!_curPaymentModeSummaryRows || _curPaymentModeSummaryRows.length === 0) {
    const curSess = _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
    openPaymentModeSummaryModal(curSess);
  }
  const s = DB.settings || {};
  const curSess = (_curPaymentModeSummaryStats && _curPaymentModeSummaryStats.curSess) || _finActiveSession || '2026–27';
  const rows = _curPaymentModeSummaryRows || [];
  const stats = _curPaymentModeSummaryStats || { totalAmount: 0, totalTxns: 0 };

  const rowsHtml = rows.map((r, idx) => `
    <tr>
      <td style="text-align:center">${idx + 1}</td>
      <td><strong>${escapeHtml(r.mode)}</strong></td>
      <td style="text-align:center">${r.count.toLocaleString('en-IN')}</td>
      <td style="text-align:right">₹${r.amount.toLocaleString('en-IN')}</td>
      <td style="text-align:right">₹${r.avg.toLocaleString('en-IN')}</td>
      <td style="text-align:center">${r.share}%</td>
      <td>${escapeHtml(r.type)}</td>
    </tr>
  `).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Payment Mode Summary - ${curSess}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page-container { min-height: 100%; display: flex; flex-direction: column; }
    .content-wrap { flex: 1 0 auto; }
    .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 8px; margin-bottom: 14px; }
    .hdr h1 { margin: 0; font-size: 20px; color: #7c3aed; }
    .hdr p { margin: 3px 0 0; font-size: 10.5px; color: #555; }
    .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 16px; }
    .kpi { border: 1px solid #cbd5e1; padding: 10px; border-radius: 6px; text-align: center; background: #f8fafc; }
    .kpi-lbl { font-size: 10px; color: #64748b; font-weight: 600; text-transform: uppercase; }
    .kpi-val { font-size: 16px; font-weight: bold; margin-top: 3px; color: #1e1b4b; }
    table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin-top: 8px; }
    thead { display: table-header-group; }
    th { background: #f1f5f9; border: 1px solid #cbd5e1; padding: 6px 8px; font-weight: 700; color: #334155; }
    td { border: 1px solid #e2e8f0; padding: 6px 8px; }
    tr { page-break-inside: avoid; }
    tfoot td { background: #ede9fe; font-weight: bold; }
    .sig { margin-top: auto; padding-top: 36px; padding-bottom: 4px; display: flex; justify-content: space-between; padding-left: 20px; padding-right: 20px; page-break-inside: avoid; break-inside: avoid; }
    .sig-line { border-top: 1.5px solid #334155; width: 175px; text-align: center; padding-top: 6px; font-size: 11px; font-weight: bold; color: #1e293b; }
  </style></head>
  <body>
    <div class="page-container">
      <div class="content-wrap">
        <div class="hdr">
          <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
          <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
          <h2 style="font-size:15px;margin:8px 0 0;color:#1e293b">Payment Mode Distribution & Audit Summary</h2>
        </div>
        <div class="kpis">
          <div class="kpi"><div class="kpi-lbl">Total Realized Collection</div><div class="kpi-val" style="color:#059669">₹${stats.totalAmount.toLocaleString('en-IN')}</div></div>
          <div class="kpi"><div class="kpi-lbl">Total Transactions</div><div class="kpi-val">${stats.totalTxns.toLocaleString('en-IN')}</div></div>
          <div class="kpi"><div class="kpi-lbl">Payment Modes</div><div class="kpi-val" style="color:#7c3aed">${rows.length} Active</div></div>
          <div class="kpi"><div class="kpi-lbl">Average Transaction</div><div class="kpi-val">₹${stats.totalTxns > 0 ? Math.round(stats.totalAmount / stats.totalTxns).toLocaleString('en-IN') : 0}</div></div>
        </div>
        <table>
          <thead>
            <tr>
              <th style="width:30px;text-align:center">#</th>
              <th style="text-align:left">Payment Mode</th>
              <th style="text-align:center">Transactions</th>
              <th style="text-align:right">Total Collected (₹)</th>
              <th style="text-align:right">Average Ticket (₹)</th>
              <th style="text-align:center">% Share</th>
              <th style="text-align:left">Channel Classification</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
          <tfoot>
            <tr>
              <td colspan="2" style="text-align:right">Total Verified Collections</td>
              <td style="text-align:center">${stats.totalTxns.toLocaleString('en-IN')}</td>
              <td style="text-align:right">₹${stats.totalAmount.toLocaleString('en-IN')}</td>
              <td style="text-align:right">₹${stats.totalTxns > 0 ? Math.round(stats.totalAmount / stats.totalTxns).toLocaleString('en-IN') : 0}</td>
              <td style="text-align:center">100.0%</td>
              <td>All Channels</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="sig">
        <div class="sig-line">Prepared By (Cashier)</div>
        <div class="sig-line">Verified By (Accountant)</div>
        <div class="sig-line">Principal Signature</div>
      </div>
      <div class="footer">
        <div>Payment Mode Distribution & Audit Summary | SHIKSHA – School Management Software</div>
        <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
      </div>
    </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// ------------------------------------------------------------
// PROBLEM 5: 4 QUICK ACTIONS (CSV, PRINT, PAYMENT MODES, CUSTOM REPORT)
// ------------------------------------------------------------
function openQuickExportModal() {
  openM('modalQuickExportReports');
}

function openQuickPrintModal() {
  openM('modalQuickPrintReports');
}

function getFinancialReportPrintData(curSess) {
  const s = (typeof DB !== 'undefined' && DB.settings) || {};
  const allTx = typeof getValidPaymentTransactions === 'function' ? getValidPaymentTransactions() : [];
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);
  const collected = sessionTx.reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0);
  const pendingRows = typeof getPendingFeesDueList === 'function' ? getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: '' }) : [];
  const pending = pendingRows.reduce((sum, r) => sum + r.amount, 0);
  const expected = collected + pending;
  const rate = expected > 0 ? (collected / expected * 100).toFixed(1) : '100.0';

  let discount = 0;
  sessionTx.forEach(tx => {
    let d = Number(tx.discountAmt || tx.discount || 0);
    if (Array.isArray(tx.items)) tx.items.forEach(it => { if (it.discount) d += Number(it.discount) || 0; });
    discount += d;
  });

  const modeStats = { 'Cash': { count: 0, amt: 0 }, 'Online / UPI': { count: 0, amt: 0 }, 'Bank Transfer': { count: 0, amt: 0 }, 'Cheque': { count: 0, amt: 0 } };
  sessionTx.forEach(tx => {
    const m = (tx.mode || 'Cash').trim();
    const a = Number(tx.amount) || 0;
    if (/upi|online|gpay|phonepe|paytm|qr/i.test(m)) { modeStats['Online / UPI'].count++; modeStats['Online / UPI'].amt += a; }
    else if (/bank|neft|rtgs|imps|transfer/i.test(m)) { modeStats['Bank Transfer'].count++; modeStats['Bank Transfer'].amt += a; }
    else if (/cheque|check|dd/i.test(m)) { modeStats['Cheque'].count++; modeStats['Cheque'].amt += a; }
    else { modeStats['Cash'].count++; modeStats['Cash'].amt += a; }
  });

  const modeRows = Object.entries(modeStats).map(([mode, d]) => `
    <tr><td><strong>${mode}</strong></td><td style="text-align:center">${d.count}</td><td style="text-align:right">₹${d.amt.toLocaleString('en-IN')}</td><td style="text-align:center">${collected > 0 ? (d.amt/collected*100).toFixed(1) : 0}%</td></tr>
  `).join('');

  const ACADEMIC_MONTHS = ['April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December', 'January', 'February', 'March'];
  const monthMap = {};
  ACADEMIC_MONTHS.forEach(m => { monthMap[m] = { month: m, receipts: 0, amount: 0 }; });
  sessionTx.forEach(tx => {
    const dt = tx.date || '';
    if (dt.includes('-')) {
      const SYS_MO = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      const mName = SYS_MO[parseInt(dt.split('-')[1], 10)];
      if (mName && monthMap[mName]) { monthMap[mName].receipts++; monthMap[mName].amount += (Number(tx.amount) || 0); }
    }
  });

  const moRows = ACADEMIC_MONTHS.map((m, idx) => `
    <tr><td style="text-align:center">${idx + 1}</td><td><strong>${m}</strong></td><td style="text-align:center">${monthMap[m].receipts}</td><td style="text-align:right">₹${monthMap[m].amount.toLocaleString('en-IN')}</td><td style="text-align:center">${collected > 0 ? (monthMap[m].amount/collected*100).toFixed(1) : 0}%</td></tr>
  `).join('');

  const clsList = typeof CLASSES !== 'undefined' ? CLASSES : [];
  const clsRows = clsList.map((c, idx) => {
    const cCol = sessionTx.filter(tx => tx.cls === c || tx._normCls === c).reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0);
    const cPending = pendingRows.filter(r => r.cls === c).reduce((sum, r) => sum + r.amount, 0);
    const cExp = cCol + cPending;
    const cRate = cExp > 0 ? (cCol / cExp * 100).toFixed(1) : '100.0';
    const cLabel = typeof clL === 'function' ? clL(c) : ('Class ' + c);
    return `<tr><td style="text-align:center">${idx + 1}</td><td><strong>${cLabel}</strong></td><td style="text-align:right">₹${cExp.toLocaleString('en-IN')}</td><td style="text-align:right;color:#16a34a">₹${cCol.toLocaleString('en-IN')}</td><td style="text-align:right;color:${cPending > 0 ? '#dc2626' : '#64748b'}">₹${cPending.toLocaleString('en-IN')}</td><td style="text-align:center">${cRate}%</td></tr>`;
  }).join('');

  const esc = (typeof escapeHtml === 'function') ? escapeHtml : (str => String(str || ''));
  const recentTop8 = sessionTx.slice(0, 8);
  const recRows = recentTop8.length > 0 ? recentTop8.map((tx, idx) => {
    const cLabel = typeof clL === 'function' ? clL(tx.cls) : ('Class ' + tx.cls);
    return `<tr><td style="text-align:center">${idx + 1}</td><td><strong>${esc(tx.receiptNo)}</strong></td><td>${esc(tx.date || '–')}</td><td><strong>${esc(tx.studentName)}</strong></td><td>${cLabel}</td><td style="text-align:center">${esc(tx.mode || 'Cash')}</td><td style="text-align:right;font-weight:bold;color:#16a34a">₹${Number(tx.amount).toLocaleString('en-IN')}</td></tr>`;
  }).join('') : `<tr><td colspan="7" style="text-align:center;padding:12px;color:#64748b">No records found</td></tr>`;

  return {
    sName: s.schoolName || 'School Management System',
    sAddr: (s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'),
    pDate: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
    collected, pending, expected, discount, rate,
    txCount: sessionTx.length,
    modeRows, moRows, clsRows, recRows
  };
}

function printFinancialReportSummary() {
  const css = `
    @page { size: A4 portrait; margin: 10mm 10mm 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; padding: 0; color: #111; font-size: 10.5px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page-container { min-height: 100%; display: flex; flex-direction: column; }
    .content-wrap { flex: 1 0 auto; }
    .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 6px; margin-bottom: 12px; }
    .hdr h1 { margin: 0; font-size: 20px; color: #7c3aed; }
    .hdr p { margin: 3px 0 0; font-size: 10.5px; color: #555; }
    .sec-title { font-size: 11px; font-weight: 700; color: #1e1b4b; margin: 10px 0 4px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
    .kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 12px; page-break-inside: avoid; }
    .kpi { border: 1px solid #cbd5e1; padding: 8px 6px; border-radius: 6px; text-align: center; background: #f8fafc; }
    .kpi-lbl { font-size: 9px; color: #64748b; font-weight: 600; text-transform: uppercase; }
    .kpi-val { font-size: 14.5px; font-weight: bold; margin-top: 3px; }
    table { width: 100%; border-collapse: collapse; font-size: 9.5px; margin-bottom: 8px; page-break-inside: auto; }
    thead { display: table-header-group; }
    th { background: #f8fafc; border: 1px solid #cbd5e1; padding: 4.5px 6px; font-weight: 700; color: #334155; }
    td { border: 1px solid #e2e8f0; padding: 4px 6px; }
    tr { page-break-inside: avoid; }
    tfoot td { background: #ede9fe; font-weight: bold; }
    .sig { margin-top: auto; padding-top: 36px; padding-bottom: 4px; display: flex; justify-content: space-between; padding-left: 20px; padding-right: 20px; page-break-inside: avoid; break-inside: avoid; }
    .sig-line { border-top: 1.5px solid #334155; width: 175px; text-align: center; padding-top: 6px; font-size: 11px; font-weight: bold; color: #1e293b; }
    .grid-2col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; page-break-inside: avoid; }
  `;
  const curSess = _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
  const d = getFinancialReportPrintData(curSess);
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Financial & Collection Reports - ${curSess}</title><style>${css}</style></head><body>
    <div class="page-container"><div class="content-wrap">
      <div class="hdr"><h1>${escapeHtml(d.sName)}</h1><p>${escapeHtml(d.sAddr)} | Session: ${curSess} | Date: ${d.pDate}</p><h2 style="font-size:14px;margin:6px 0 0;color:#1e293b">Annual Financial & Fee Collection Executive Report</h2></div>
      <div class="kpis">
        <div class="kpi"><div class="kpi-lbl">Total Fee Collected</div><div class="kpi-val" style="color:#059669">₹${d.collected.toLocaleString('en-IN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Pending Dues</div><div class="kpi-val" style="color:#dc2626">₹${d.pending.toLocaleString('en-IN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Total Expected</div><div class="kpi-val">₹${d.expected.toLocaleString('en-IN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Discount Given</div><div class="kpi-val" style="color:#d97706">₹${d.discount.toLocaleString('en-IN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Collection Rate</div><div class="kpi-val" style="color:#7c3aed">${d.rate}%</div></div>
      </div>
      <div class="grid-2col">
        <div><div class="sec-title">1. Payment Mode Breakdown</div><table><thead><tr><th>Mode</th><th style="text-align:center">Txns</th><th style="text-align:right">Collected (₹)</th><th style="text-align:center">% Share</th></tr></thead><tbody>${d.modeRows}</tbody><tfoot><tr><td>Total Realized</td><td style="text-align:center">${d.txCount}</td><td style="text-align:right">₹${d.collected.toLocaleString('en-IN')}</td><td style="text-align:center">100%</td></tr></tfoot></table></div>
        <div><div class="sec-title">2. Monthly Collection Distribution</div><table><thead><tr><th style="width:25px;text-align:center">#</th><th>Month</th><th style="text-align:center">Receipts</th><th style="text-align:right">Amount (₹)</th><th style="text-align:center">%</th></tr></thead><tbody>${d.moRows}</tbody><tfoot><tr><td colspan="2" style="text-align:right">Total</td><td style="text-align:center">${d.txCount}</td><td style="text-align:right">₹${d.collected.toLocaleString('en-IN')}</td><td style="text-align:center">100%</td></tr></tfoot></table></div>
      </div>
      <div class="sec-title" style="margin-top:10px">3. Class-Wise Collection & Outstanding Dues Summary</div>
      <table><thead><tr><th style="width:25px;text-align:center">#</th><th>Class</th><th style="text-align:right">Total Expected (₹)</th><th style="text-align:right">Total Collected (₹)</th><th style="text-align:right">Outstanding Dues (₹)</th><th style="text-align:center">Collection Rate</th></tr></thead><tbody>${d.clsRows}</tbody><tfoot><tr><td colspan="2" style="text-align:right">Institutional Aggregate</td><td style="text-align:right">₹${d.expected.toLocaleString('en-IN')}</td><td style="text-align:right;color:#059669">₹${d.collected.toLocaleString('en-IN')}</td><td style="text-align:right;color:#dc2626">₹${d.pending.toLocaleString('en-IN')}</td><td style="text-align:center">${d.rate}%</td></tr></tfoot></table>
      <div class="sec-title" style="margin-top:10px">4. Recent Collections Audit Register (Latest 8 Receipts)</div>
      <table><thead><tr><th style="width:25px;text-align:center">#</th><th>Receipt No.</th><th style="text-align:center">Date</th><th>Student Name</th><th>Class</th><th style="text-align:center">Mode</th><th style="text-align:right">Amount (₹)</th></tr></thead><tbody>${d.recRows}</tbody></table>
      <div style="border:1px solid #e2e8f0;border-radius:6px;padding:8px 12px;background:#fdfdff;font-size:9.5px;line-height:1.5;color:#334155;margin-top:8px;page-break-inside:avoid">
        <strong>Official Executive Financial Declaration:</strong> This report reflects verified accounting ledgers for Academic Session ${curSess} at ${escapeHtml(d.sName)}. Verified collections stand at <strong>₹${d.collected.toLocaleString('en-IN')}</strong> with an institutional realization recovery rate of <strong>${d.rate}%</strong>.
      </div>
    </div>
    <div class="sig"><div class="sig-line">Prepared By (Accountant)</div><div class="sig-line">Checked & Verified By</div><div class="sig-line">Principal Signature</div></div>
    <div class="footer" style="margin-top:10px;display:flex;justify-content:space-between;font-size:9.5px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:6px">
      <div>Executive Financial Summary | SHIKSHA – School Management Software</div>
      <div>Printed on: ${d.pDate}</div>
    </div>
    </div></body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// C. Download Master Ledger (PDF) - Real Vector PDF via Electron
async function downloadMasterLedgerPDF() {
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';
  const allTx = getValidPaymentTransactions();
  const sessionTx = allTx.filter(tx => !tx.session || tx.session === curSess || tx._normSession === curSess);

  if (sessionTx.length === 0) {
    toast('No payment records to generate Master Ledger PDF!', 'warning');
    return;
  }

  let totalGross = 0;
  let totalDiscount = 0;
  let totalNet = 0;

  const rowsHtml = sessionTx.map((tx, idx) => {
    const amt = Number(tx.amount) || 0;
    let disc = Number(tx.discountAmt || tx.discount || 0);
    if (Array.isArray(tx.items)) {
      tx.items.forEach(it => { if (it.discount) disc += Number(it.discount) || 0; });
    }
    const gross = amt + disc;
    totalGross += gross;
    totalDiscount += disc;
    totalNet += amt;

    return `
      <tr>
        <td style="text-align:center">${idx + 1}</td>
        <td><strong>${escapeHtml(tx.receiptNo)}</strong></td>
        <td>${escapeHtml(tx.date || '–')}</td>
        <td><strong>${escapeHtml(tx.studentName)}</strong></td>
        <td>${escapeHtml(tx.admno || '–')}</td>
        <td>${clL(tx.cls)}${tx.section ? ' (' + escapeHtml(tx.section) + ')' : ''}</td>
        <td>${escapeHtml(tx._summaryPeriod || tx.period || 'Fee')}</td>
        <td style="text-align:center">${escapeHtml(tx.mode || 'Cash')}</td>
        <td style="text-align:right">₹${gross.toLocaleString('en-IN')}</td>
        <td style="text-align:right;color:#d97706">${disc > 0 ? '₹' + disc.toLocaleString('en-IN') : '–'}</td>
        <td style="text-align:right;font-weight:bold;color:#16a34a">₹${amt.toLocaleString('en-IN')}</td>
      </tr>
    `;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Master Fee Collection Ledger - ${curSess}</title>
  <style>
    @page { size: A4 landscape; margin: 10mm; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 10px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page-container { min-height: 100%; display: flex; flex-direction: column; }
    .content-wrap { flex: 1 0 auto; }
    .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 6px; margin-bottom: 10px; }
    .hdr h1 { margin: 0; font-size: 18px; color: #7c3aed; }
    .hdr p { margin: 2px 0 0; font-size: 10px; color: #555; }
    .meta-bar { display: flex; justify-content: space-between; background: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 4px; padding: 6px 10px; margin-bottom: 10px; font-size: 10.5px; }
    table { width: 100%; border-collapse: collapse; font-size: 9.5px; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; }
    th { background: #7c3aed; color: #fff; padding: 5px 6px; text-align: left; font-size: 9.5px; border: 1px solid #6d28d9; }
    td { padding: 4px 6px; border: 1px solid #e2e8f0; vertical-align: middle; }
    tr:nth-child(even) td { background: #faf5ff; }
    tfoot td { background: #ede9fe; font-weight: bold; border-top: 2px solid #7c3aed; font-size: 10px; }
    .footer { margin-top: auto; padding-top: 14px; padding-bottom: 4px; display: flex; justify-content: space-between; border-top: 1px dashed #cbd5e1; font-size: 9.5px; color: #555; page-break-inside: avoid; break-inside: avoid; }
  </style></head>
  <body>
    <div class="page-container">
      <div class="content-wrap">
        <div class="hdr">
          <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
          <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
          <h2 style="font-size:14px;margin:4px 0 0;color:#1e1b4b">MASTER FEE COLLECTION & AUDIT LEDGER</h2>
        </div>

        <div class="meta-bar">
          <div>Total Receipts: <strong>${sessionTx.length.toLocaleString('en-IN')}</strong></div>
          <div>Total Gross: <strong>₹${totalGross.toLocaleString('en-IN')}</strong></div>
          <div>Total Concessions: <strong>₹${totalDiscount.toLocaleString('en-IN')}</strong></div>
          <div>Total Realized: <strong style="color:#16a34a">₹${totalNet.toLocaleString('en-IN')}</strong></div>
        </div>

        <table>
          <thead>
            <tr>
              <th style="width:30px;text-align:center">#</th>
              <th>Receipt No.</th>
              <th>Date</th>
              <th>Student Name</th>
              <th>Adm. No.</th>
              <th>Class</th>
              <th>Period</th>
              <th style="text-align:center">Mode</th>
              <th style="text-align:right">Gross (₹)</th>
              <th style="text-align:right">Discount (₹)</th>
              <th style="text-align:right">Net Paid (₹)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
          <tfoot>
            <tr>
              <td colspan="8" style="text-align:center">Grand Totals (${sessionTx.length} Receipts)</td>
              <td style="text-align:right">₹${totalGross.toLocaleString('en-IN')}</td>
              <td style="text-align:right;color:#d97706">₹${totalDiscount.toLocaleString('en-IN')}</td>
              <td style="text-align:right;color:#16a34a">₹${totalNet.toLocaleString('en-IN')}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div class="footer">
        <div>Master Fee Accounts Register | SHIKSHA – School Management Software</div>
        <div>Authorized Signatory: <strong>${escapeHtml(s.principalName || 'Principal')}</strong></div>
        <div>Generated on: ${new Date().toLocaleString('en-IN')}</div>
      </div>
    </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.exportPDF) {
    const safeSess = curSess.replace(/[^a-zA-Z0-9_-]/g, '_');
    toast('Generating Master Fee Ledger PDF...', 'info');
    const res = await window.electronAPI.exportPDF({
      filename: `Master_Fee_Ledger_${safeSess}.pdf`,
      html,
      landscape: true
    });
    if (res && res.success) {
      toast('Master Fee Ledger PDF saved successfully to ' + res.filePath, 'success');
    } else if (res && res.error) {
      toast('Failed to save PDF: ' + res.error, 'error');
    }
  } else if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// D. Custom Report
let _curCustomReportRows = [];
let _curCustomReportType = 'collections';

function openCustomFinancialReportModal() {
  const clsSel = document.getElementById('cfr_class');
  if (clsSel) {
    clsSel.innerHTML = '<option value="">All Classes</option>' + (CLASSES || []).map(c => `<option value="${c}">${clL(c)}</option>`).join('');
  }
  const sessSel = document.getElementById('cfr_session');
  if (sessSel) {
    const allSess = (DB.sessions || []).map(x => x.name || x);
    const curS = _finActiveSession || (DB.settings && DB.settings.currentSession) || '2026–27';
    if (!allSess.includes(curS)) allSess.unshift(curS);
    sessSel.innerHTML = allSess.map(s => `<option value="${s}" ${s === curS ? 'selected' : ''}>Session ${s}</option>`).join('');
  }

  const fromEl = document.getElementById('cfr_from');
  const toEl = document.getElementById('cfr_to');
  const now = new Date();
  const y = now.getFullYear();
  if (fromEl && !fromEl.value) fromEl.value = `${y}-04-01`;
  if (toEl && !toEl.value) toEl.value = now.toISOString().split('T')[0];

  onCustomReportTypeChange('collections');
  openM('modalCustomFinancialReport');
}

function onCustomReportTypeChange(repType) {
  _curCustomReportType = repType;
  const wrapMode = document.getElementById('cfr_wrap_mode');
  const wrapFrom = document.getElementById('cfr_wrap_from');
  const wrapTo = document.getElementById('cfr_wrap_to');
  const wrapMonth = document.getElementById('cfr_wrap_month');

  if (repType === 'dues') {
    if (wrapMode) wrapMode.style.display = 'none';
    if (wrapFrom) wrapFrom.style.display = 'none';
    if (wrapTo) wrapTo.style.display = 'none';
    if (wrapMonth) wrapMonth.style.display = 'flex';
  } else if (repType === 'concessions') {
    if (wrapMode) wrapMode.style.display = 'none';
    if (wrapFrom) wrapFrom.style.display = 'flex';
    if (wrapTo) wrapTo.style.display = 'flex';
    if (wrapMonth) wrapMonth.style.display = 'none';
  } else {
    // collections
    if (wrapMode) wrapMode.style.display = 'flex';
    if (wrapFrom) wrapFrom.style.display = 'flex';
    if (wrapTo) wrapTo.style.display = 'flex';
    if (wrapMonth) wrapMonth.style.display = 'flex';
  }

  runCustomFinancialReport();
}

function runCustomFinancialReport() {
  const repType = _curCustomReportType;
  const targetSession = document.getElementById('cfr_session')?.value || _finActiveSession || '2026–27';
  const cls = document.getElementById('cfr_class')?.value || '';
  const month = document.getElementById('cfr_month')?.value || '';
  const mode = document.getElementById('cfr_mode')?.value || '';
  const fromDate = document.getElementById('cfr_from')?.value || '';
  const toDate = document.getElementById('cfr_to')?.value || '';

  const thead = document.getElementById('cfr_table_head');
  const tbody = document.getElementById('cfr_table_body');
  const tfoot = document.getElementById('cfr_table_foot');
  const badge = document.getElementById('cfr_summary_badge');

  if (repType === 'dues') {
    // Outstanding Dues Report Query
    if (thead) {
      thead.innerHTML = `
        <tr>
          <th style="width:40px;text-align:center">#</th>
          <th>Admission No.</th>
          <th>Student Name</th>
          <th>Class</th>
          <th>Section</th>
          <th>Father Name</th>
          <th>Due Period</th>
          <th style="text-align:right">Pending Due (₹)</th>
        </tr>
      `;
    }

    const pendingList = getPendingFeesDueList({ sessMode: 'current', dueType: 'all', month: month });
    const filtered = pendingList.filter(r => {
      if (cls && r.cls !== cls) return false;
      return true;
    });

    _curCustomReportRows = filtered;
    if (badge) badge.textContent = `${filtered.length} Defaulters`;

    if (tbody) {
      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:24px;color:#94A3B8">No outstanding dues matching criteria</td></tr>';
      } else {
        tbody.innerHTML = filtered.slice(0, 150).map((r, i) => `
          <tr>
            <td style="text-align:center;color:#64748B">${i + 1}</td>
            <td><span class="chip cb2">${escapeHtml(r.admno || '–')}</span></td>
            <td><strong style="color:#7C3AED">${escapeHtml(r.name)}</strong></td>
            <td>${clL(r.cls)}</td>
            <td style="text-align:center">${escapeHtml(r.section || 'A')}</td>
            <td style="color:#64748B">${escapeHtml(r.fatherName || '–')}</td>
            <td>${escapeHtml(r.period || month || 'Session ' + targetSession)}</td>
            <td style="text-align:right;font-weight:700;color:#DC2626">₹${Number(r.amount).toLocaleString('en-IN')}</td>
          </tr>
        `).join('');
      }
    }

    if (tfoot) {
      const tot = filtered.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      tfoot.innerHTML = `
        <tr>
          <td colspan="7" style="text-align:center">Total Pending Dues (${filtered.length} Students)</td>
          <td style="text-align:right;color:#DC2626">₹${tot.toLocaleString('en-IN')}</td>
        </tr>
      `;
    }

  } else if (repType === 'concessions') {
    // Fee Concessions Query
    if (thead) {
      thead.innerHTML = `
        <tr>
          <th style="width:40px;text-align:center">#</th>
          <th>Receipt No.</th>
          <th>Date</th>
          <th>Student Name</th>
          <th>Class</th>
          <th>Reason</th>
          <th style="text-align:right">Discount (₹)</th>
          <th style="text-align:right">Net Paid (₹)</th>
        </tr>
      `;
    }

    const allTx = getValidPaymentTransactions();
    const sessionTx = allTx.filter(tx => !tx.session || tx.session === targetSession || tx._normSession === targetSession);

    const rows = [];
    sessionTx.forEach(tx => {
      if (fromDate && tx.date && tx.date < fromDate) return;
      if (toDate && tx.date && tx.date > toDate) return;
      if (cls && tx.cls !== cls) return;

      let d = Number(tx.discountAmt || tx.discount || 0);
      let reason = tx.discountReason || '';
      if (Array.isArray(tx.items)) {
        tx.items.forEach(it => {
          if (it.discount) d += Number(it.discount) || 0;
          if (it.discountReason && !reason) reason = it.discountReason;
        });
      }

      if (d > 0) {
        rows.push({
          receiptNo: tx.receiptNo,
          date: tx.date || '–',
          studentName: tx.studentName,
          cls: tx.cls,
          reason: reason || 'Concession',
          discount: d,
          netPaid: Number(tx.amount) || 0
        });
      }
    });

    _curCustomReportRows = rows;
    if (badge) badge.textContent = `${rows.length} Concessions`;

    if (tbody) {
      if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:24px;color:#94A3B8">No concessions matching criteria</td></tr>';
      } else {
        tbody.innerHTML = rows.slice(0, 150).map((r, i) => `
          <tr>
            <td style="text-align:center;color:#64748B">${i + 1}</td>
            <td><strong style="color:#7C3AED">${escapeHtml(r.receiptNo)}</strong></td>
            <td>${escapeHtml(r.date)}</td>
            <td><strong>${escapeHtml(r.studentName)}</strong></td>
            <td>${clL(r.cls)}</td>
            <td>${escapeHtml(r.reason)}</td>
            <td style="text-align:right;font-weight:700;color:#D97706">₹${r.discount.toLocaleString('en-IN')}</td>
            <td style="text-align:right;font-weight:700;color:#16A34A">₹${r.netPaid.toLocaleString('en-IN')}</td>
          </tr>
        `).join('');
      }
    }

    if (tfoot) {
      const totD = rows.reduce((s, r) => s + r.discount, 0);
      const totP = rows.reduce((s, r) => s + r.netPaid, 0);
      tfoot.innerHTML = `
        <tr>
          <td colspan="6" style="text-align:center">Total Concessions Allowed</td>
          <td style="text-align:right;color:#D97706">₹${totD.toLocaleString('en-IN')}</td>
          <td style="text-align:right;color:#16A34A">₹${totP.toLocaleString('en-IN')}</td>
        </tr>
      `;
    }

  } else {
    // Fee Collections Query
    if (thead) {
      thead.innerHTML = `
        <tr>
          <th style="width:40px;text-align:center">#</th>
          <th>Receipt No.</th>
          <th>Date</th>
          <th>Student Name</th>
          <th>Class</th>
          <th>Period</th>
          <th style="text-align:center">Mode</th>
          <th style="text-align:right">Amount (₹)</th>
        </tr>
      `;
    }

    const allTx = getValidPaymentTransactions();
    const filtered = allTx.filter(tx => {
      if (tx.session && tx.session !== targetSession && tx._normSession !== targetSession) return false;
      if (fromDate && tx.date && tx.date < fromDate) return false;
      if (toDate && tx.date && tx.date > toDate) return false;
      if (cls && tx.cls !== cls) return false;
      if (mode && tx.mode !== mode) return false;
      if (month) {
        let hasM = false;
        if (Array.isArray(tx.items)) hasM = tx.items.some(it => it.month === month);
        if (!hasM && tx.period && tx.period.includes(month)) hasM = true;
        if (!hasM && tx.date) {
          const parts = tx.date.split('-');
          if (parts.length >= 2 && SYS_MONTHS[parseInt(parts[1], 10) - 1] === month) hasM = true;
        }
        if (!hasM) return false;
      }
      return true;
    });

    _curCustomReportRows = filtered;
    if (badge) badge.textContent = `${filtered.length} Records`;

    if (tbody) {
      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:24px;color:#94A3B8">No records matching query criteria</td></tr>';
      } else {
        tbody.innerHTML = filtered.slice(0, 150).map((tx, idx) => `
          <tr>
            <td style="text-align:center;color:#64748B">${idx + 1}</td>
            <td><strong style="color:#7C3AED">${escapeHtml(tx.receiptNo)}</strong></td>
            <td>${escapeHtml(tx.date || '–')}</td>
            <td style="font-weight:600">${escapeHtml(tx.studentName)}</td>
            <td>${clL(tx.cls)}${tx.section ? ' (' + escapeHtml(tx.section) + ')' : ''}</td>
            <td style="font-size:11.5px;color:#64748B">${escapeHtml(tx._summaryPeriod || tx.period || 'Fee')}</td>
            <td style="text-align:center"><span class="chip cb2">${escapeHtml(tx.mode || 'Cash')}</span></td>
            <td style="text-align:right;font-weight:700">₹${Number(tx.amount).toLocaleString('en-IN')}</td>
          </tr>
        `).join('');
      }
    }

    if (tfoot) {
      const totalAmt = filtered.reduce((s, tx) => s + (Number(tx.amount) || 0), 0);
      tfoot.innerHTML = `
        <tr>
          <td colspan="7" style="text-align:center">Filtered Query Total</td>
          <td style="text-align:right;font-weight:700;color:#16A34A">₹${totalAmt.toLocaleString('en-IN')}</td>
        </tr>
      `;
    }
  }
}

async function exportCustomReportCSV() {
  if (!_curCustomReportRows || _curCustomReportRows.length === 0) {
    toast('No query records to export!', 'warning');
    return;
  }
  const repType = _curCustomReportType;
  let csv = '';

  if (repType === 'dues') {
    csv = 'Admission No,Student Name,Class,Section,Father Name,Period,Pending Due\n';
    _curCustomReportRows.forEach(r => {
      csv += `"${r.admno}","${r.name}","${r.cls}","${r.section || 'A'}","${r.fatherName || ''}","${r.period || ''}",${r.amount}\n`;
    });
  } else if (repType === 'concessions') {
    csv = 'Receipt No,Date,Student Name,Class,Reason,Discount,Net Paid\n';
    _curCustomReportRows.forEach(r => {
      csv += `"${r.receiptNo}","${r.date}","${r.studentName}","${r.cls}","${r.reason}",${r.discount},${r.netPaid}\n`;
    });
  } else {
    csv = 'Receipt No,Date,Student Name,Class,Section,Period,Mode,Amount\n';
    _curCustomReportRows.forEach(tx => {
      csv += `"${tx.receiptNo}","${tx.date}","${tx.studentName}","${tx.cls}","${tx.section || 'A'}","${tx._summaryPeriod || tx.period || ''}","${tx.mode}",${tx.amount}\n`;
    });
  }

  await expCSV(`custom_report_${repType}.csv`, csv);
}

function printCustomReport() {
  if (!_curCustomReportRows || _curCustomReportRows.length === 0) {
    toast('No query records to print!', 'warning');
    return;
  }
  const s = DB.settings || {};
  const repType = _curCustomReportType;
  const targetSession = document.getElementById('cfr_session')?.value || _finActiveSession || '2026–27';

  let title = 'Custom Financial Report';
  let theadHtml = '';
  let tbodyHtml = '';
  let tfootHtml = '';

  if (repType === 'dues') {
    title = `Custom Outstanding Dues Report - Session ${targetSession}`;
    theadHtml = '<tr><th>#</th><th>Adm. No.</th><th>Student Name</th><th>Class</th><th>Section</th><th>Father Name</th><th style="text-align:right">Pending Due (₹)</th></tr>';
    tbodyHtml = _curCustomReportRows.slice(0, 200).map((r, i) => `
      <tr>
        <td style="text-align:center">${i + 1}</td>
        <td>${escapeHtml(r.admno || '–')}</td>
        <td><strong>${escapeHtml(r.name)}</strong></td>
        <td>${clL(r.cls)}</td>
        <td style="text-align:center">${escapeHtml(r.section || 'A')}</td>
        <td>${escapeHtml(r.fatherName || '–')}</td>
        <td style="text-align:right;color:#dc2626;font-weight:bold">₹${Number(r.amount).toLocaleString('en-IN')}</td>
      </tr>
    `).join('');
    const tot = _curCustomReportRows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    tfootHtml = `<tr><td colspan="6" style="text-align:center">Total Pending Dues</td><td style="text-align:right;color:#dc2626">₹${tot.toLocaleString('en-IN')}</td></tr>`;
  } else if (repType === 'concessions') {
    title = `Custom Fee Concession Report - Session ${targetSession}`;
    theadHtml = '<tr><th>#</th><th>Receipt #</th><th>Date</th><th>Student Name</th><th>Class</th><th>Reason</th><th style="text-align:right">Concession (₹)</th><th style="text-align:right">Net Paid (₹)</th></tr>';
    tbodyHtml = _curCustomReportRows.slice(0, 200).map((r, i) => `
      <tr>
        <td style="text-align:center">${i + 1}</td>
        <td><strong>${r.receiptNo}</strong></td>
        <td>${r.date}</td>
        <td>${r.studentName}</td>
        <td>${clL(r.cls)}</td>
        <td>${r.reason}</td>
        <td style="text-align:right;color:#d97706;font-weight:bold">₹${r.discount.toLocaleString('en-IN')}</td>
        <td style="text-align:right">₹${r.netPaid.toLocaleString('en-IN')}</td>
      </tr>
    `).join('');
    const totD = _curCustomReportRows.reduce((sum, r) => sum + r.discount, 0);
    const totP = _curCustomReportRows.reduce((sum, r) => sum + r.netPaid, 0);
    tfootHtml = `<tr><td colspan="6" style="text-align:center">Total Concessions Allowed</td><td style="text-align:right;color:#d97706">₹${totD.toLocaleString('en-IN')}</td><td style="text-align:right">₹${totP.toLocaleString('en-IN')}</td></tr>`;
  } else {
    title = `Custom Fee Collections Report - Session ${targetSession}`;
    theadHtml = '<tr><th>#</th><th>Receipt No.</th><th>Date</th><th>Student Name</th><th>Class</th><th>Period</th><th>Mode</th><th style="text-align:right">Amount (₹)</th></tr>';
    tbodyHtml = _curCustomReportRows.slice(0, 200).map((tx, i) => `
      <tr>
        <td style="text-align:center">${i + 1}</td>
        <td><strong>${tx.receiptNo}</strong></td>
        <td>${tx.date}</td>
        <td>${tx.studentName}</td>
        <td>${clL(tx.cls)}</td>
        <td>${tx._summaryPeriod || tx.period || ''}</td>
        <td style="text-align:center">${tx.mode}</td>
        <td style="text-align:right"><strong>₹${Number(tx.amount).toLocaleString('en-IN')}</strong></td>
      </tr>
    `).join('');
    const totA = _curCustomReportRows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    tfootHtml = `<tr><td colspan="7" style="text-align:center">Total Collections Filtered</td><td style="text-align:right;color:#16a34a">₹${totA.toLocaleString('en-IN')}</td></tr>`;
  }

  const html = `
    <!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm 10mm; }
      * { box-sizing: border-box; }
      html, body { height: 100%; margin: 0; padding: 0; }
      body { font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .page-container { min-height: 100%; display: flex; flex-direction: column; }
      .content-wrap { flex: 1 0 auto; }
      .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 8px; margin-bottom: 12px; }
      .hdr h1 { margin: 0; font-size: 20px; color: #7c3aed; }
      .hdr p { margin: 3px 0 0; font-size: 11px; color: #555; }
      table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin-top: 10px; }
      thead { display: table-header-group; }
      tr { page-break-inside: avoid; }
      th, td { border: 1px solid #cbd5e1; padding: 6px 8px; }
      th { background: #f3e8ff; color: #4c1d95; font-weight: bold; }
      tfoot td { background: #ede9fe; font-weight: bold; border-top: 2px solid #7c3aed; }
      .footer { margin-top: auto; padding-top: 18px; padding-bottom: 4px; display: flex; justify-content: space-between; border-top: 1px dashed #cbd5e1; font-size: 10px; color: #666; page-break-inside: avoid; break-inside: avoid; }
    </style></head>
    <body>
      <div class="page-container">
        <div class="content-wrap">
          <div class="hdr">
            <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
            <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${targetSession}</p>
            <h2 style="font-size:15px;margin:6px 0 0;color:#1e293b">${title}</h2>
          </div>
          <table>
            <thead>${theadHtml}</thead>
            <tbody>${tbodyHtml}</tbody>
            <tfoot>${tfootHtml}</tfoot>
          </table>
        </div>
        <div class="footer">
          <div>Custom Accounts Query | SHIKSHA – School Management Software</div>
          <div>Authorized Signatory: <strong>${escapeHtml(s.principalName || 'Principal')}</strong> | Printed on: ${new Date().toLocaleString('en-IN')}</div>
        </div>
      </div>
    </body></html>
  `;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}

// ------------------------------------------------------------
// DAILY FEE COLLECTION & AUDIT REPORT
// ------------------------------------------------------------
let curDailyCollRows = [];

function openDailyCollectionReport() {
  const today = new Date().toISOString().split('T')[0];
  const fromEl = document.getElementById('dcr_from');
  const toEl = document.getElementById('dcr_to');
  if (fromEl && !fromEl.value) {
    const hasToday = (DB.payments || []).some(p => p.date === today && !p.reversed);
    if (hasToday) {
      fromEl.value = today;
      if (toEl) toEl.value = today;
    } else {
      const latestDate = (DB.payments || []).reduce((max, p) => (p.date && p.date > max ? p.date : max), '') || today;
      fromEl.value = latestDate;
      if (toEl) toEl.value = latestDate;
    }
  }

  renderDailyCollectionData();
  openM('dailyCollM');
}

function setDailyFilterRange(type) {
  const todayObj = new Date();
  const today = todayObj.toISOString().split('T')[0];
  const fromEl = document.getElementById('dcr_from');
  const toEl = document.getElementById('dcr_to');
  if (!fromEl || !toEl) return;

  if (type === 'today') {
    fromEl.value = today;
    toEl.value = today;
  } else if (type === 'yesterday') {
    const yest = new Date(todayObj);
    yest.setDate(yest.getDate() - 1);
    const yStr = yest.toISOString().split('T')[0];
    fromEl.value = yStr;
    toEl.value = yStr;
  } else if (type === 'thisMonth') {
    const y = todayObj.getFullYear();
    const m = String(todayObj.getMonth() + 1).padStart(2, '0');
    fromEl.value = `${y}-${m}-01`;
    toEl.value = today;
  }
  renderDailyCollectionData();
}

function renderDailyCollectionData() {
  const fromEl = document.getElementById('dcr_from');
  const toEl = document.getElementById('dcr_to');
  const fromDate = fromEl?.value || '';
  const toDate = toEl?.value || '';

  const allPayments = (DB.payments || []).filter(p => {
    if (!p.date) return false;
    if (fromDate && p.date < fromDate) return false;
    if (toDate && p.date > toDate) return false;
    return true;
  });

  allPayments.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.receiptNo || '').localeCompare(a.receiptNo || ''));
  curDailyCollRows = allPayments;

  let totalCollected = 0;
  let cashTotal = 0;
  let upiTotal = 0;
  let bankTotal = 0;
  let chequeTotal = 0;

  allPayments.forEach(p => {
    if (p.reversed) return;
    const amt = Number(p.amount) || 0;
    totalCollected += amt;
    const m = p.mode || 'Cash';
    if (m === 'Cash') cashTotal += amt;
    else if (m.includes('UPI') || m.includes('Online')) upiTotal += amt;
    else if (m.includes('Cheque')) chequeTotal += amt;
    else bankTotal += amt;
  });

  // Render cards container if present in DOM
  const cardsEl = document.getElementById('dcrSummaryCards');
  if (cardsEl) {
    cardsEl.innerHTML = `
      <div style="background:var(--bg);border-radius:8px;padding:10px 12px;border:1px solid var(--bdr)">
        <div style="font-size:11px;color:var(--txt2);font-weight:600">💵 Cash</div>
        <div style="font-size:16px;font-weight:700;color:var(--txt);margin-top:2px">₹${cashTotal.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:var(--bg);border-radius:8px;padding:10px 12px;border:1px solid var(--bdr)">
        <div style="font-size:11px;color:var(--txt2);font-weight:600">📱 UPI / QR</div>
        <div style="font-size:16px;font-weight:700;color:var(--txt);margin-top:2px">₹${upiTotal.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:var(--bg);border-radius:8px;padding:10px 12px;border:1px solid var(--bdr)">
        <div style="font-size:11px;color:var(--txt2);font-weight:600">🏦 Bank Transfer</div>
        <div style="font-size:16px;font-weight:700;color:var(--txt);margin-top:2px">₹${bankTotal.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:var(--bg);border-radius:8px;padding:10px 12px;border:1px solid var(--bdr)">
        <div style="font-size:11px;color:var(--txt2);font-weight:600">💳 Cheque / Other</div>
        <div style="font-size:16px;font-weight:700;color:var(--txt);margin-top:2px">₹${chequeTotal.toLocaleString('en-IN')}</div>
      </div>
      <div style="background:#eafaf1;border-radius:8px;padding:10px 12px;border:1px solid #a9dfbf">
        <div style="font-size:11px;color:#16a34a;font-weight:700">💰 Grand Total (${allPayments.length} Recs)</div>
        <div style="font-size:18px;font-weight:700;color:#16a34a;margin-top:2px">₹${totalCollected.toLocaleString('en-IN')}</div>
      </div>
    `;
  }

  // Update individual summary values if present
  const elTot = document.getElementById('dcr_sum_total');
  if (elTot) elTot.textContent = '₹' + totalCollected.toLocaleString('en-IN');
  const elCash = document.getElementById('dcr_sum_cash');
  if (elCash) elCash.textContent = '₹' + cashTotal.toLocaleString('en-IN');
  const elUpi = document.getElementById('dcr_sum_upi');
  if (elUpi) elUpi.textContent = '₹' + upiTotal.toLocaleString('en-IN');
  const elBank = document.getElementById('dcr_sum_bank');
  if (elBank) elBank.textContent = '₹' + bankTotal.toLocaleString('en-IN');
  const elCheque = document.getElementById('dcr_sum_cheque');
  if (elCheque) elCheque.textContent = '₹' + chequeTotal.toLocaleString('en-IN');
  const elCount = document.getElementById('dcr_count');
  if (elCount) elCount.textContent = allPayments.length.toString();

  const tbody = document.getElementById('dcrTableBody') || document.getElementById('dcr_table_body');
  if (!tbody) return;

  if (allPayments.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;padding:24px;color:#94A3B8">No collection records found for the selected date range</td></tr>';
    return;
  }

  tbody.innerHTML = allPayments.map((p, idx) => {
    const isOnline = (p.mode || '').includes('UPI') || (p.mode || '').includes('Online');
    const isCash = (p.mode || '').includes('Cash') || !p.mode;
    const badgeCls = isCash ? 'cb1' : (isOnline ? 'cb2' : 'cb3');

    return `
      <tr style="${p.reversed ? 'opacity:0.6;background:#FEF2F2' : ''}">
        <td><strong style="color:#7C3AED">${escapeHtml(p.receiptNo)}</strong></td>
        <td>${escapeHtml(p.date || '–')}</td>
        <td><strong>${escapeHtml(p.studentName)}</strong></td>
        <td style="text-align:center"><span class="chip cb2">${escapeHtml(p.admno || '–')}</span></td>
        <td style="text-align:center">${clL(p.cls)}${p.section ? ' (' + escapeHtml(p.section) + ')' : ''}</td>
        <td>${escapeHtml(p.category || p._summaryPeriod || p.period || 'Fee')}</td>
        <td style="text-align:center"><span class="chip ${badgeCls}">${escapeHtml(p.mode || 'Cash')}</span></td>
        <td style="text-align:center">${p.reversed ? '<span style="color:#DC2626;font-weight:700">VOID</span>' : '<span style="color:#16A34A;font-weight:600">VALID</span>'}</td>
        <td style="text-align:right;font-weight:700;${p.reversed ? 'text-decoration:line-through;color:#94A3B8' : 'color:#0F172A'}">₹${Number(p.amount).toLocaleString('en-IN')}</td>
      </tr>
    `;
  }).join('');
}

function generateDailyCollectionReport() {
  if (!curDailyCollRows || !curDailyCollRows.length) {
    const fromEl = document.getElementById('dcr_from');
    const toEl = document.getElementById('dcr_to');
    if (fromEl && !fromEl.value) {
      const today = new Date().toISOString().split('T')[0];
      const hasToday = (DB.payments || []).some(p => p.date === today && !p.reversed);
      const defDate = hasToday ? today : ((DB.payments || []).reduce((max, p) => (p.date && p.date > max ? p.date : max), '') || today);
      fromEl.value = defDate;
      if (toEl) toEl.value = defDate;
    }
    renderDailyCollectionData();
  }
  if (!curDailyCollRows || !curDailyCollRows.length) {
    const latestDate = (DB.payments || []).reduce((max, p) => (p.date && p.date > max ? p.date : max), '');
    curDailyCollRows = (DB.payments || []).filter(p => !latestDate || p.date === latestDate);
    curDailyCollRows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.receiptNo || '').localeCompare(a.receiptNo || ''));
  }
  return curDailyCollRows;
}

async function expDailyCollectionCSV() {
  if (!curDailyCollRows.length) {
    toast('No daily collection records to export!', 'warning');
    return;
  }
  let csv = 'Receipt No,Date,Student Name,Admission No,Class,Section,Category,Mode,Status,Amount\n';
  curDailyCollRows.forEach(p => {
    csv += `"${p.receiptNo}","${p.date}","${p.studentName}","${p.admno || ''}","${p.cls}","${p.section || 'A'}","${p.category || 'Fee'}","${p.mode}","${p.reversed ? 'VOID' : 'VALID'}",${p.amount}\n`;
  });
  await expCSV('daily_collection_audit_report.csv', csv);
}

function exportDailyCollectionCSV() {
  return expDailyCollectionCSV();
}

function printDailyCollectionReport() {
  if (!curDailyCollRows || !curDailyCollRows.length) {
    generateDailyCollectionReport();
  }
  if (!curDailyCollRows || !curDailyCollRows.length) {
    toast('No collection transactions to print!', 'warning');
    return;
  }

  const fromDate = document.getElementById('dcr_from')?.value || '';
  const toDate = document.getElementById('dcr_to')?.value || '';
  const s = DB.settings || {};
  const curSess = _finActiveSession || s.currentSession || '2026–27';

  let totalCollected = 0;
  let cash = 0, upi = 0, bank = 0, cheque = 0;
  let validCount = 0;
  let minDate = '', maxDate = '';

  curDailyCollRows.forEach(p => {
    if (p.date) {
      if (!minDate || p.date < minDate) minDate = p.date;
      if (!maxDate || p.date > maxDate) maxDate = p.date;
    }
    if (p.reversed) return;
    validCount++;
    const amt = Number(p.amount) || 0;
    totalCollected += amt;
    const m = p.mode || 'Cash';
    if (m === 'Cash') cash += amt;
    else if (m.includes('UPI') || m.includes('Online')) upi += amt;
    else if (m.includes('Cheque')) cheque += amt;
    else bank += amt;
  });

  const rangeLabel = (fromDate && toDate && fromDate === toDate)
    ? `Date: ${fromDate}`
    : (fromDate && toDate)
      ? `Date Range: ${fromDate} to ${toDate}`
      : (minDate && maxDate && minDate === maxDate)
        ? `Date: ${minDate}`
        : `Date Range: ${minDate || '–'} to ${maxDate || '–'}`;

  const rowsHtml = curDailyCollRows.map((p, i) => `
    <tr style="${p.reversed ? 'background:#fdecea;color:#888' : ''}">
      <td style="text-align:center">${i + 1}</td>
      <td><strong>${escapeHtml(p.receiptNo)}</strong></td>
      <td style="text-align:center">${escapeHtml(p.date || '–')}</td>
      <td>
        <strong>${escapeHtml(p.studentName)}</strong>
        ${p.admno ? `<div style="font-size:9.5px;color:#64748B">Adm: ${escapeHtml(p.admno)}</div>` : ''}
      </td>
      <td style="text-align:center">${clL(p.cls)}${p.section ? ' (' + escapeHtml(p.section) + ')' : ''}</td>
      <td>${escapeHtml(p.category || p._summaryPeriod || p.period || 'Fee')}</td>
      <td style="text-align:center">${escapeHtml(p.mode || 'Cash')}</td>
      <td style="text-align:center">${p.reversed ? '<span style="color:#c0392b;font-weight:bold">VOID</span>' : '<span style="color:#16a34a;font-weight:600">VALID</span>'}</td>
      <td style="text-align:right;${p.reversed ? 'text-decoration:line-through;color:#94a3b8' : 'font-weight:bold'}">₹${Number(p.amount).toLocaleString('en-IN')}</td>
    </tr>
  `).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Daily Fee Collection Report</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page-container { min-height: 100%; display: flex; flex-direction: column; }
    .content-wrap { flex: 1 0 auto; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 10px; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; }
    th { background: #7c3aed; color: #fff; padding: 6px 7px; text-align: left; font-size: 10px; border: 1px solid #6d28d9; }
    td { padding: 5px 7px; border: 1px solid #cbd5e1; }
    tfoot td { background: #ede9fe; font-weight: bold; border-top: 2px solid #7c3aed; }
    .hdr { text-align: center; border-bottom: 2px solid #7c3aed; padding-bottom: 8px; margin-bottom: 12px; }
    .hdr h1 { margin: 0; font-size: 20px; color: #7c3aed; }
    .hdr p { margin: 3px 0 0; font-size: 11px; color: #555; }
    .summary-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 12px; }
    .sum-card { background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 8px; text-align: center; }
    .sum-val { font-size: 13px; font-weight: bold; margin-top: 2px; }
    .sig { margin-top: auto; padding-top: 42px; padding-bottom: 6px; display: flex; justify-content: space-between; padding-left: 20px; padding-right: 20px; page-break-inside: avoid; break-inside: avoid; }
    .sig-line { border-top: 1.5px solid #334155; width: 175px; text-align: center; padding-top: 6px; font-size: 11px; font-weight: bold; color: #1e293b; }
    .footer { margin-top: auto; padding-top: 10px; padding-bottom: 4px; display: flex; justify-content: space-between; border-top: 1px dashed #cbd5e1; font-size: 10px; color: #666; page-break-inside: avoid; break-inside: avoid; }
  </style></head><body>
    <div class="page-container">
      <div class="content-wrap">
        <div class="hdr">
          <h1>${escapeHtml(s.schoolName || 'School Management System')}</h1>
          <p>${escapeHtml((s.schoolAddr || s.schoolAddress || 'Amanpur, Kasganj Road, Uttar Pradesh'))} | Academic Session: ${curSess}</p>
          <h2 style="font-size:15px;margin:6px 0 0;color:#1e1b4b">DAILY FEE COLLECTION & AUDIT REPORT</h2>
          <div style="font-size:11px;color:#64748B;margin-top:3px">${rangeLabel}</div>
        </div>

        <div class="summary-grid">
          <div class="sum-card"><div>Cash</div><div class="sum-val">₹${cash.toLocaleString('en-IN')}</div></div>
          <div class="sum-card"><div>UPI / Online</div><div class="sum-val">₹${upi.toLocaleString('en-IN')}</div></div>
          <div class="sum-card"><div>Bank Transfer</div><div class="sum-val">₹${bank.toLocaleString('en-IN')}</div></div>
          <div class="sum-card"><div>Cheque / Other</div><div class="sum-val">₹${cheque.toLocaleString('en-IN')}</div></div>
          <div class="sum-card" style="background:#eafaf1;border-color:#a9dfbf;color:#16a34a"><div>Total Realized</div><div class="sum-val">₹${totalCollected.toLocaleString('en-IN')}</div></div>
        </div>

        <table>
          <thead>
            <tr>
              <th style="text-align:center;width:28px">#</th>
              <th>Receipt #</th>
              <th style="text-align:center">Date</th>
              <th>Student Details</th>
              <th style="text-align:center">Class</th>
              <th>Fee Category / Period</th>
              <th style="text-align:center">Mode</th>
              <th style="text-align:center">Status</th>
              <th style="text-align:right">Amount (₹)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
          <tfoot>
            <tr>
              <td colspan="2" style="text-align:center">Grand Totals</td>
              <td colspan="4" style="text-align:center">${validCount} Valid Transactions (${curDailyCollRows.length} Total)</td>
              <td colspan="2" style="text-align:center">Cash + UPI + Bank</td>
              <td style="text-align:right;color:#16a34a">₹${totalCollected.toLocaleString('en-IN')}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div class="sig">
        <div class="sig-line">Prepared By</div>
        <div class="sig-line">Accountant</div>
        <div class="sig-line">Principal</div>
      </div>

      <div class="footer">
        <div>Daily Fee Audit Register | SHIKSHA – School Management Software</div>
        <div>Printed on: ${new Date().toLocaleString('en-IN')}</div>
      </div>
    </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('','_blank');
    if (w) { w.document.write(html); w.document.close(); }
  }
}


async function expSt() {
  const list = DB.students || [];
  if (!list.length) {
    toast('No students found to export', 'warning');
    return;
  }
  let csv = 'Admission No,SR No,Name,Father Name,Mother Name,DOB,Gender,Blood Group,Phone,Email,Class,Section,Session,Status,Address\n';
  list.forEach(s => {
    const cSrNo = (s.srNo || '').replace(/"/g, '""');
    const cName = (s.name || '').replace(/"/g, '""');
    const cFather = (s.father || '').replace(/"/g, '""');
    const cMother = (s.mother || '').replace(/"/g, '""');
    const cAddr = (s.address || '').replace(/"/g, '""');
    csv += `"${s.admno}","${cSrNo}","${cName}","${cFather}","${cMother}","${s.dob || ''}","${s.gender || ''}","${s.blood || ''}","${s.phone || ''}","${s.email || ''}","${s.cls}","${s.section || 'A'}","${s.session || ''}","${s.status || 'Active'}","${cAddr}"\n`;
  });
  await expCSV('students_master_report.csv', csv);
}

async function expFe() {
  let csv = 'Receipt No,Admission No,SR No,Student Name,Class,Section,Billing Period,Fee Category,Amount,Paid Status,Payment Date,Payment Mode\n';
  ensurePerformanceIndices();
  if (DB.fees && typeof DB.fees === 'object') {
    Object.entries(DB.fees).forEach(([k, arr]) => {
      if (!Array.isArray(arr) || arr.length === 0) return;
      const parts = k.split('_');
      const sid = parseInt(parts[0]);
      const s = getStudentById(sid);
      if (!s) return;
      const period = parts[1] + ' ' + parts[2];
      const cName = (s.name || '').replace(/"/g, '""');
      const cSrNo = (s.srNo || '').replace(/"/g, '""');
      arr.filter(f => f.enabled !== false).forEach(f => {
        csv += `"${f.receiptNo || ''}","${s.admno}","${cSrNo}","${cName}","${s.cls}","${s.section || 'A'}","${period}","${f.type}",${f.amount},"${f.paid ? 'Paid' : 'Due'}","${f.date || ''}","${f.mode || ''}"\n`;
      });
    });
  }
  await expCSV('fee_collection_master_report.csv', csv);
}

async function expCSV(filename, content) {
  if (isEl) {
    const res = await window.electronAPI.exportCSV(filename, content);
    if (res && res.success) toast('Exported CSV: ' + filename);
  } else {
    const blob = new Blob(['\uFEFF' + content], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    toast('Downloaded: ' + filename);
  }
}

// ============================================================
// 11. BACKUP AND ATOMIC RESTORE
// ============================================================
async function doBackup() {
  if (isEl) {
    const res = await window.electronAPI.backupData(DB);
    if (res && res.success) {
      logActivity('Backup Created', 'Generated JSON data backup file at: ' + res.filePath);
      toast('Backup saved successfully!');
    }
  } else {
    const b = new Blob([JSON.stringify(DB, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = 'school_data_backup_' + Date.now() + '.json';
    a.click();
    toast('Backup downloaded!');
  }
}

async function doRestore() {
  if (isEl) {
    const res = await window.electronAPI.restoreData();
    if (!res) return;
    if (res.error) {
      toast('Malformed backup file: ' + res.error, 'error');
      return;
    }
    const incoming = res.data;
    if (!incoming || typeof incoming !== 'object' || !Array.isArray(incoming.students)) {
      toast('Invalid backup format: Must contain valid school data and students array!', 'error');
      return;
    }

    if (confirm('RESTORE CONFIRMATION:\n\nThis operation will restore your database from the selected backup.\nA safety snapshot of current data will be created automatically prior to restoration.\n\nDo you wish to proceed?')) {
      await window.electronAPI.createSafetyBackup();
      migrateExistingData(incoming);
      saveDB(true);
      applyBranding();
      renderDB();
      logActivity('Backup Restored', 'Restored complete database from: ' + res.filePath);
      toast('Data successfully restored from backup!');
    }
  } else {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json';
    inp.onchange = e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = ev => {
        try {
          const parsed = JSON.parse(ev.target.result);
          if (!parsed || !Array.isArray(parsed.students)) {
            toast('Invalid backup file structure!', 'error');
            return;
          }
          if (confirm('Confirm restore from file? Current data will be replaced safely.')) {
            migrateExistingData(parsed);
            saveDB(true);
            applyBranding();
            renderDB();
            toast('Data restored from file!');
          }
        } catch(err) {
          toast('Failed to parse backup JSON file: ' + err.message, 'error');
        }
      };
      reader.readAsText(file);
    };
    inp.click();
  }
}

// ============================================================
// 12. ACTIVITY HISTORY / AUDIT LOG
// ============================================================
function renderHistory() {
  const tb = document.getElementById('histTb');
  if (!tb) return;
  const list = DB.history || [];
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="3" class="empty">No logged activity yet. System actions will be recorded here automatically.</td></tr>';
    return;
  }
  tb.innerHTML = list.map(item => {
    const dateFormatted = new Date(item.timestamp).toLocaleString('en-IN');
    return `<tr>
      <td style="white-space:nowrap;font-size:11.5px;color:var(--txt2)">${dateFormatted}</td>
      <td><span class="chip cb2">${item.actionType}</span></td>
      <td>${item.description}</td>
    </tr>`;
  }).join('');
}

// ============================================================
// 13. SETTINGS MANAGEMENT
// ============================================================
let pendingCustomLogo = undefined;

function onAdmissionPrefixChange() {
  const pfx = (document.getElementById('set_adm_prefix')?.value || '').trim();
  const maxIssued = getMaxIssuedAdmissionNumber(pfx);
  const configuredVal = parseInt(DB.nextAdm, 10);
  const effectiveNextSeq = (maxIssued === 0) 
    ? ((configuredVal && configuredVal > 0) ? configuredVal : 1)
    : ((configuredVal && configuredVal > maxIssued) ? configuredVal : (maxIssued + 1));

  const admInput = document.getElementById('set_next_adm');
  if (admInput) admInput.value = effectiveNextSeq;

  const noteEl = document.getElementById('set_next_adm_note');
  if (noteEl) {
    if (maxIssued > 0) {
      noteEl.innerHTML = `Highest issued: <strong>${pfx}${maxIssued}</strong> (${(DB.students || []).length} total students). Existing numbers are preserved to prevent duplicates.`;
    } else {
      noteEl.innerHTML = `No student records exist yet for this prefix. Starting value will apply to the first enrolled student.`;
    }
  }
}

// ============================================================
// CUSTOM ACADEMIC SESSION DROPDOWN (No Overlap, Clean Separation)
// ============================================================
function renderSessionDropdownOptions() {
  const sessEl = document.getElementById('set_cur_session');
  const labelEl = document.getElementById('session_dropdown_label');
  const menuEl = document.getElementById('session_dropdown_menu');
  if (!menuEl) return;

  const cur = (sessEl && sessEl.value) || (DB.settings && DB.settings.currentSession) || '2026–27';
  if (labelEl) {
    labelEl.textContent = cur || 'Select Academic Session';
  }

  const sessions = (DB.sessions && DB.sessions.length > 0) 
    ? DB.sessions 
    : (sessEl && sessEl.options && sessEl.options.length > 0)
      ? Array.from(sessEl.options).map(o => ({ name: o.value }))
      : [{ name: '2026–27' }, { name: '2025–26' }];

  let html = '';
  sessions.forEach(sess => {
    const isSelected = (sess.name === cur);
    const escapedName = (sess.name || '').replace(/"/g, '&quot;').replace(/'/g, "\\'");
    html += `
      <div class="settings-dropdown-item ${isSelected ? 'is-selected' : ''}" 
           role="option" 
           aria-selected="${isSelected ? 'true' : 'false'}"
           onclick="selectSessionDropdownOption('${escapedName}')">
        <span>${sess.name}</span>
        ${isSelected ? `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#7939D6" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>` : ''}
      </div>
    `;
  });
  menuEl.innerHTML = html;
}

function toggleSessionDropdown(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  const wrap = document.getElementById('custom_session_dropdown');
  const btn = document.getElementById('session_dropdown_btn');
  if (!wrap) return;

  const isOpen = wrap.classList.contains('is-open');
  if (isOpen) {
    closeSessionDropdown();
  } else {
    renderSessionDropdownOptions();
    wrap.classList.add('is-open');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
}

function closeSessionDropdown() {
  const wrap = document.getElementById('custom_session_dropdown');
  const btn = document.getElementById('session_dropdown_btn');
  if (wrap) wrap.classList.remove('is-open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function selectSessionDropdownOption(val) {
  const curSess = (DB && DB.settings && DB.settings.currentSession) || document.getElementById('set_cur_session')?.value;
  if (curSess && val !== curSess) {
    const confirmed = confirm(`Switch Academic Session?\n\nYou are switching the active academic session from "${curSess}" to "${val}".\nHistorical session financial records will remain protected.\n\nDo you wish to proceed?`);
    if (!confirmed) {
      closeSessionDropdown();
      return;
    }
  }
  const sessEl = document.getElementById('set_cur_session');
  if (sessEl) {
    sessEl.value = val;
    sessEl.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const labelEl = document.getElementById('session_dropdown_label');
  if (labelEl) labelEl.textContent = val;

  renderSessionDropdownOptions();
  closeSessionDropdown();

  const btn = document.getElementById('session_dropdown_btn');
  if (btn) btn.focus();
}

function handleSessionDropdownKey(e) {
  const wrap = document.getElementById('custom_session_dropdown');
  if (!wrap) return;
  const isOpen = wrap.classList.contains('is-open');

  if (e.key === 'Enter' || e.key === ' ' || (!isOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) {
    e.preventDefault();
    toggleSessionDropdown();
  } else if (e.key === 'Escape' && isOpen) {
    e.preventDefault();
    closeSessionDropdown();
  }
}

document.addEventListener('click', function(e) {
  const wrap = document.getElementById('custom_session_dropdown');
  if (wrap && wrap.classList.contains('is-open')) {
    if (!wrap.contains(e.target)) {
      closeSessionDropdown();
    }
  }
});

function loadSettingsForm() {
  fillDDs();
  pendingCustomLogo = undefined;
  const s = DB.settings || {};
  const nameEl = document.getElementById('set_school_name');
  if (nameEl) nameEl.value = s.schoolName || '';
  const addrEl = document.getElementById('set_school_addr');
  if (addrEl) addrEl.value = s.schoolAddr || '';
  const phEl = document.getElementById('set_school_phone');
  if (phEl) phEl.value = s.schoolPhone || '';
  const sessEl = document.getElementById('set_cur_session');
  if (sessEl) sessEl.value = s.currentSession || '2026–27';
  if (typeof renderSessionDropdownOptions === 'function') {
    renderSessionDropdownOptions();
  }
  const admPfxEl = document.getElementById('set_adm_prefix');
  if (admPfxEl) admPfxEl.value = s.admissionPrefix || '';
  const rcptPfxEl = document.getElementById('set_rcpt_prefix');
  if (rcptPfxEl) rcptPfxEl.value = s.receiptPrefix || 'REC-';
  const princEl = document.getElementById('set_principal_name');
  if (princEl) princEl.value = s.principalName || '';

  const prefix = s.admissionPrefix || '';
  const maxIssued = getMaxIssuedAdmissionNumber(prefix);
  const configuredVal = parseInt(DB.nextAdm, 10);
  const effectiveNextSeq = (maxIssued === 0) 
    ? ((configuredVal && configuredVal > 0) ? configuredVal : 1)
    : ((configuredVal && configuredVal > maxIssued) ? configuredVal : (maxIssued + 1));

  const nextAdmEl = document.getElementById('set_next_adm');
  if (nextAdmEl) nextAdmEl.value = effectiveNextSeq;

  const noteEl = document.getElementById('set_next_adm_note');
  if (noteEl) {
    if (maxIssued > 0) {
      noteEl.innerHTML = `Highest issued: <strong>${prefix}${maxIssued}</strong> (${(DB.students || []).length} total students). Existing numbers are preserved to prevent duplicates.`;
    } else {
      noteEl.innerHTML = `No student records exist yet. Starting value will apply to the first enrolled student.`;
    }
  }

  const customLogo = (s.schoolLogo && s.schoolLogo !== 'logo.png') ? s.schoolLogo : '';
  const prevImg = document.getElementById('set_logo_preview');
  if (prevImg) {
    prevImg.src = customLogo || 'assets/default-school-logo.svg';
    prevImg.style.display = 'block';
  }
  const rmBtn = document.getElementById('btnRemoveLogo');
  if (rmBtn) {
    rmBtn.style.display = customLogo ? 'inline-flex' : 'none';
  }
}

async function browseLogoFile() {
  if (isEl) {
    const dataUri = await window.electronAPI.selectLogo();
    if (dataUri) {
      pendingCustomLogo = dataUri;
      const prevImg = document.getElementById('set_logo_preview');
      if (prevImg) {
        prevImg.src = dataUri;
        prevImg.style.display = 'block';
      }
      const rmBtn = document.getElementById('btnRemoveLogo');
      if (rmBtn) rmBtn.style.display = 'inline-flex';
      toast('New logo selected. Click "Save Settings" below to persist.');
    }
  } else {
    toast('Logo upload is supported in the desktop installed app', 'warning');
  }
}

function removeCustomLogo() {
  pendingCustomLogo = '';
  const prevImg = document.getElementById('set_logo_preview');
  if (prevImg) {
    prevImg.src = 'assets/default-school-logo.svg';
    prevImg.style.display = 'block';
  }
  const rmBtn = document.getElementById('btnRemoveLogo');
  if (rmBtn) rmBtn.style.display = 'none';
  toast('Custom logo removed. Default school emblem will be used. Click "Save Settings" to persist.');
}

async function saveSettingsForm() {
  try {
    if (isDataCorrupted) {
      toast('Cannot save settings: Database is in emergency recovery state. Please restore a backup first.', 'error');
      return;
    }

    const nameEl = document.getElementById('set_school_name');
    const name = (nameEl ? nameEl.value : '').trim();
    if (!name) {
      toast('School Name is required and cannot be empty!', 'error');
      if (nameEl) nameEl.focus();
      return;
    }

    if (!DB.settings) DB.settings = {};
    DB.settings.schoolName = name;
    DB.settings.schoolAddr = (document.getElementById('set_school_addr')?.value || '').trim();
    DB.settings.schoolPhone = (document.getElementById('set_school_phone')?.value || '').trim();
    
    const sessEl = document.getElementById('set_cur_session');
    if (sessEl && sessEl.value) {
      DB.settings.currentSession = sessEl.value;
    }
    
    const prefix = (document.getElementById('set_adm_prefix')?.value || '').trim();
    DB.settings.admissionPrefix = prefix;

    DB.settings.receiptPrefix = (document.getElementById('set_rcpt_prefix')?.value || '').trim() || 'REC-';
    DB.settings.principalName = (document.getElementById('set_principal_name')?.value || '').trim();

    // Staged logo changes:
    // Only alter DB.settings.schoolLogo if user selected or removed a logo.
    // Otherwise, preserve whatever logo currently exists (custom logo or empty string).
    if (pendingCustomLogo !== undefined) {
      DB.settings.schoolLogo = pendingCustomLogo;
      pendingCustomLogo = undefined;
    } else if (DB.settings.schoolLogo === 'logo.png') {
      DB.settings.schoolLogo = '';
    }

    // Handle Next Admission Sequence Configuration & Duplicate Protection
    const maxIssued = getMaxIssuedAdmissionNumber(prefix);
    const nextAdmEl = document.getElementById('set_next_adm');
    let enteredVal = parseInt(nextAdmEl ? nextAdmEl.value : '', 10);

    if (isNaN(enteredVal) || enteredVal <= 0) {
      enteredVal = (DB.nextAdm && DB.nextAdm > 0) ? DB.nextAdm : 1;
      if (nextAdmEl) nextAdmEl.value = enteredVal;
    }

    let finalNextAdm = enteredVal;
    if (maxIssued > 0 && enteredVal <= maxIssued) {
      finalNextAdm = maxIssued + 1;
      DB.nextAdm = finalNextAdm;
      if (nextAdmEl) nextAdmEl.value = finalNextAdm;
      toast(`Preserving existing student records (highest issued: ${prefix}${maxIssued}). Next admission number set to ${prefix}${finalNextAdm} to prevent duplicate records.`, 'warning', 7000);
    } else {
      DB.nextAdm = finalNextAdm;
    }

    const saveOk = await saveDB(true);
    if (saveOk) {
      applyBranding();
      logActivity('Settings Updated', `School configuration updated: ${name}`);
      toast('Application settings saved successfully!');
      const customLogo = (DB.settings.schoolLogo && DB.settings.schoolLogo !== 'logo.png') ? DB.settings.schoolLogo : '';
      const rmBtn = document.getElementById('btnRemoveLogo');
      if (rmBtn) {
        rmBtn.style.display = customLogo ? 'inline-flex' : 'none';
      }
      const prevImg = document.getElementById('set_logo_preview');
      if (prevImg) {
        prevImg.src = customLogo || 'assets/default-school-logo.svg';
        prevImg.style.display = 'block';
      }
      onAdmissionPrefixChange();
    } else {
      toast('Failed to save settings: ' + (lastSaveError || 'Persistence error'), 'error');
    }
  } catch (err) {
    console.error('saveSettingsForm error:', err);
    toast('Error saving settings: ' + (err.message || 'Unknown error'), 'error');
  }
}

// ============================================================
// GLOBAL SEARCH IMPLEMENTATION
// ============================================================
let gSearchDebounceTimer = null;
let gSearchResults = [];
let gSearchActiveIdx = -1;

function onGlobalSearchInput(val) {
  clearTimeout(gSearchDebounceTimer);
  gSearchDebounceTimer = setTimeout(() => {
    performGlobalSearch(val);
  }, 150);
}

function onGlobalSearchFocus() {
  const inp = document.getElementById('gSch');
  if (inp && inp.value.trim().length > 0) {
    performGlobalSearch(inp.value);
  }
}

function closeGlobalSearchDropdown() {
  const dd = document.getElementById('gSchDropdown');
  if (dd) {
    dd.style.display = 'none';
    dd.innerHTML = '';
  }
  gSearchResults = [];
  gSearchActiveIdx = -1;
}

function performGlobalSearch(query) {
  const q = (query || '').trim().toLowerCase();
  const dd = document.getElementById('gSchDropdown');
  if (!dd) return;

  if (!q) {
    closeGlobalSearchDropdown();
    return;
  }

  ensurePerformanceIndices();
  const students = DB.students || [];
  gSearchResults = [];
  for (let i = 0; i < students.length; i++) {
    const s = students[i];
    if (s._searchStr ? s._searchStr.includes(q) : (
      (s.name && s.name.toLowerCase().includes(q)) ||
      (s.father && s.father.toLowerCase().includes(q)) ||
      String(s.admno).toLowerCase().includes(q) ||
      (s.srNo && String(s.srNo).toLowerCase().includes(q)) ||
      (s.phone && String(s.phone).toLowerCase().includes(q))
    )) {
      gSearchResults.push(s);
      if (gSearchResults.length >= 10) break;
    }
  }

  gSearchActiveIdx = -1;

  if (gSearchResults.length === 0) {
    dd.innerHTML = `<div style="padding:14px;font-size:12px;color:var(--txt2);text-align:center">No students found matching "<strong>${escapeHtml(q)}</strong>"</div>`;
    dd.style.display = 'block';
    return;
  }

  dd.innerHTML = gSearchResults.map((s, idx) => {
    const isInactive = s.status === 'Inactive' || s.status === 'Left School';
    return `
      <div id="gs_item_${idx}" class="gs-res-item" onclick="selectGlobalSearchResult(${s.id})" onmouseover="highlightGlobalSearchItem(${idx})" style="padding:9px 12px;border-bottom:1px solid var(--bdr);cursor:pointer;display:flex;justify-content:space-between;align-items:center;transition:background 0.15s">
        <div>
          <div style="font-weight:700;font-size:13px;display:flex;align-items:center;gap:6px">
            <span>${escapeHtml(s.name)}</span>
            <span class="chip cb2" style="font-size:10px;padding:1px 6px">Adm: ${escapeHtml(s.admno)}</span>
            ${s.srNo ? `<span class="chip" style="background:var(--card);border:1px solid var(--bdr);font-size:10px;padding:1px 6px">SR: ${escapeHtml(s.srNo)}</span>` : ''}
            ${isInactive ? `<span class="chip cr" style="font-size:9.5px;padding:1px 5px">${escapeHtml(s.status)}</span>` : ''}
          </div>
          <div style="font-size:11px;color:var(--txt2);margin-top:2px">
            Class ${clL(s.cls)} (Sec ${escapeHtml(s.section || 'A')})${s.father ? ' • Father: ' + escapeHtml(s.father) : ''}${s.phone ? ' • 📞 ' + escapeHtml(s.phone) : ''}
          </div>
        </div>
        <div style="text-align:right">
          <button class="btn bp bsm" style="font-size:10.5px;padding:3px 8px;pointer-events:none">View Ledger ➔</button>
        </div>
      </div>
    `;
  }).join('');
  dd.style.display = 'block';
}

function highlightGlobalSearchItem(idx) {
  gSearchActiveIdx = idx;
  gSearchResults.forEach((_, i) => {
    const el = document.getElementById(`gs_item_${i}`);
    if (el) {
      if (i === idx) {
        el.style.background = '#eef6fc';
        el.style.borderLeft = '3px solid var(--blu)';
      } else {
        el.style.background = '#ffffff';
        el.style.borderLeft = 'none';
      }
    }
  });
}

function onGlobalSearchKeyDown(e) {
  const dd = document.getElementById('gSchDropdown');
  if (!dd || dd.style.display === 'none' || gSearchResults.length === 0) {
    if (e.key === 'Escape') closeGlobalSearchDropdown();
    return;
  }

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    gSearchActiveIdx = (gSearchActiveIdx + 1) % gSearchResults.length;
    highlightGlobalSearchItem(gSearchActiveIdx);
    const itemEl = document.getElementById(`gs_item_${gSearchActiveIdx}`);
    if (itemEl && typeof itemEl.scrollIntoView === 'function') itemEl.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    gSearchActiveIdx = (gSearchActiveIdx - 1 + gSearchResults.length) % gSearchResults.length;
    highlightGlobalSearchItem(gSearchActiveIdx);
    const itemEl = document.getElementById(`gs_item_${gSearchActiveIdx}`);
    if (itemEl && typeof itemEl.scrollIntoView === 'function') itemEl.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (gSearchActiveIdx >= 0 && gSearchActiveIdx < gSearchResults.length) {
      selectGlobalSearchResult(gSearchResults[gSearchActiveIdx].id);
    } else if (gSearchResults.length > 0) {
      selectGlobalSearchResult(gSearchResults[0].id);
    }
  } else if (e.key === 'Escape') {
    closeGlobalSearchDropdown();
    const inp = document.getElementById('gSch');
    if (inp && typeof inp.blur === 'function') inp.blur();
  }
}

function selectGlobalSearchResult(studentId) {
  closeGlobalSearchDropdown();
  const s = (DB.students || []).find(st => st.id === studentId);
  const inp = document.getElementById('gSch');
  if (inp && s) {
    inp.value = '';
  }
  curFSid = studentId;
  if (typeof selectStudentForPayment === 'function') {
    selectStudentForPayment(studentId);
  }
  if (typeof openStudentFeeDetailsModal === 'function') {
    openStudentFeeDetailsModal(studentId);
  }
}

// Global click-outside listener for search dropdown
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', function(e) {
    const sb = e.target && e.target.closest ? e.target.closest('.sb') : null;
    if (!sb) {
      closeGlobalSearchDropdown();
    }
  });
}

function gSchFn(q) {
  onGlobalSearchInput(q);
}

// ============================================================
// TRANSPORT FEES MODULE (EXACT REFERENCE DESIGN)
// ============================================================

var transportState = {
  activeSession: '',
  collectSession: null,
  activeMonth: '',
  activeClass: 'all',
  activeStatus: 'all',
  activeStop: 'all',
  quickSearch: '',
  selectedStudentForCollect: null,
  selectedStudentForAssign: null,
  selectedStudentForDetails: null,
  activeReceipt: null,
  isDefaultView: true,
  assignSearch: '',
  assignClassFilter: 'all',
  assignStatusFilter: 'all',
  collectSearch: '',
  collectClassFilter: 'all'
};

// ============================================================
// DATE & MONTH KEY HELPERS
// ============================================================

// Returns current local month key e.g. "2026-10"
function getCurrentMonthKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

// Convert "2026-10" -> "October 2026"
function monthKeyToDisplay(monthKey) {
  if (!monthKey || typeof monthKey !== 'string') return '';
  const s = monthKey.trim();
  if (!s.includes('-')) return s;
  const parts = s.split('-');
  if (parts.length < 2) return s;
  const yr = parts[0];
  const moNum = parseInt(parts[1], 10);
  const moName = SYS_MONTHS[moNum - 1] || '';
  return moName ? `${moName} ${yr}` : s;
}

// Convert "October 2026" -> "2026-10"
function displayToMonthKey(monthStr) {
  if (!monthStr || typeof monthStr !== 'string') return '';
  const s = monthStr.trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const parts = s.split(/\s+/);
  if (parts.length < 2) return s;
  const moName = parts[0];
  const yr = parts[1];
  const idx = SYS_MONTHS.indexOf(moName);
  if (idx >= 0) {
    return `${yr}-${String(idx + 1).padStart(2, '0')}`;
  }
  return s;
}

// Get academic months array for a given session string e.g. "2026–27" -> ['April 2026', ..., 'March 2027']
function getTransportAcademicMonths(sessionName) {
  const [startYear, endYear] = parseSessionYears(sessionName || (DB.settings && DB.settings.currentSession));
  return MONTHS_LIST.map((m, idx) => {
    const yr = idx < 9 ? startYear : endYear;
    return `${m} ${yr}`;
  });
}

// Chronological numeric sort key e.g. "October 2026" -> 202610, "May" -> 202605, "2026-10" -> 202610
function getFeeMonthSortKey(monthStrOrKey, sessionContext) {
  if (!monthStrOrKey) return 0;
  const s = String(monthStrOrKey).trim();
  if (!s || s.toLowerCase() === 'start' || s.toLowerCase() === 'session start') return 0;

  // 1. Direct ISO format e.g. "2026-05" or "2026-05-15"
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})/);
  if (isoMatch) {
    return parseInt(isoMatch[1], 10) * 100 + parseInt(isoMatch[2], 10);
  }

  // 2. Format with month name and optional year e.g. "May 2026", "October 2026", "May", "April"
  const parts = s.split(/[\s,–—\-_]+/);
  let foundMonthName = null;
  let foundYear = null;

  for (const part of parts) {
    if (/^\d{4}$/.test(part)) {
      foundYear = parseInt(part, 10);
    } else {
      const fullIdx = SYS_MONTHS.findIndex(m => m.toLowerCase() === part.toLowerCase());
      if (fullIdx >= 0) {
        foundMonthName = SYS_MONTHS[fullIdx];
      } else {
        const abbrIdx = SYS_MONTHS.findIndex(m => m.toLowerCase().startsWith(part.toLowerCase().slice(0, 3)));
        if (abbrIdx >= 0 && part.length >= 3) {
          foundMonthName = SYS_MONTHS[abbrIdx];
        }
      }
    }
  }

  // Determine session years for year inference if year was omitted
  let startYear = 2026;
  let endYear = 2027;
  try {
    const sess = sessionContext || (typeof transportState !== 'undefined' && transportState.activeSession) || (typeof DB !== 'undefined' && DB.settings && DB.settings.currentSession);
    if (sess && typeof parseSessionYears === 'function') {
      [startYear, endYear] = parseSessionYears(sess);
    }
  } catch (e) {}

  if (foundMonthName) {
    const calendarMonth = SYS_MONTHS.indexOf(foundMonthName) + 1; // 1 to 12
    if (!foundYear) {
      // In academic session (April to March):
      // April (4) to December (12) are startYear (e.g. 2026)
      // January (1) to March (3) are endYear (e.g. 2027)
      foundYear = calendarMonth >= 4 ? startYear : endYear;
    }
    return foundYear * 100 + calendarMonth;
  }

  if (foundYear) {
    return foundYear * 100;
  }

  return 0;
}

// Check if a month is within effective transport assignment period
function isMonthInAssignmentPeriod(targetMonth, effectiveFrom, stoppedAt, isActive) {
  const targetKey = getFeeMonthSortKey(targetMonth);
  if (!targetKey) return false;

  // 1. Check start of enrollment
  if (effectiveFrom && String(effectiveFrom).trim().toLowerCase() !== 'start') {
    const fromKey = getFeeMonthSortKey(effectiveFrom);
    if (fromKey && targetKey < fromKey) return false;
  }

  // 2. Check cessation / removal
  if (stoppedAt) {
    const toKey = getFeeMonthSortKey(stoppedAt);
    if (toKey && targetKey > toKey) return false;
  } else if (isActive === false) {
    // If student assignment is inactive and no stoppedAt specified, not enrolled
    return false;
  }

  return true;
}

// Get all active students from DB.students
function getActiveTransportStudents() {
  if (!DB || !Array.isArray(DB.students)) return [];
  if (!_activeTransportStudentsCache) {
    _activeTransportStudentsCache = DB.students.filter(s => s && s.status === 'Active');
  }
  return _activeTransportStudentsCache;
}

// Calculate total paid and discount for a student in a specific month
function getStudentMonthTransportAccounting(studentId, monthStrOrKey) {
  let paid = 0;
  let discount = 0;
  const targetKey = displayToMonthKey(monthStrOrKey);
  const targetDisplay = monthKeyToDisplay(monthStrOrKey);

  ensurePerformanceIndices();
  const payments = _idxTransportPaymentsByStudent.get(studentId) || [];
  payments.forEach(p => {
    if (!p.reversed && isValidTransportPayment(p)) {
      if (Array.isArray(p.allocations)) {
        p.allocations.forEach(al => {
          const alKey = displayToMonthKey(al.month);
          if (al.month === monthStrOrKey || al.month === targetDisplay || alKey === targetKey) {
            const pAlloc = safeNum(al.paidAllocated, 0);
            const dAlloc = safeNum(al.discountAllocated, 0);
            if (pAlloc > 0) paid += pAlloc;
            if (dAlloc > 0) discount += dAlloc;
          }
        });
      } else if (p.month) {
        const pKey = displayToMonthKey(p.month + (p.year ? ' ' + p.year : ''));
        if (pKey === targetKey) {
          const amt = safeNum(p.amountReceived !== undefined ? p.amountReceived : p.amount, 0);
          if (amt > 0) paid += amt;
        }
      }
    }
  });
  return { paid, discount };
}

// Calculate previous academic session dues for transport
function getStudentPreviousSessionTransportDues(studentId, activeSession) {
  if (!studentId) return 0;
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[studentId];
  if (!assign) return 0;

  const [curStartYear] = parseSessionYears(activeSession || (DB.settings && DB.settings.currentSession) || '2026–27');
  const sessionStartSortKey = curStartYear * 100 + 4; // April of session start year e.g. 202604

  let prevDues = 0;
  const fromKey = getFeeMonthSortKey(assign.effectiveFrom);
  if (fromKey && fromKey < sessionStartSortKey) {
    const toKey = assign.stoppedAt ? Math.min(getFeeMonthSortKey(assign.stoppedAt), sessionStartSortKey - 1) : (sessionStartSortKey - 1);
    let curKey = fromKey;
    while (curKey <= toKey) {
      const yr = Math.floor(curKey / 100);
      const mo = curKey % 100;
      const moStr = `${SYS_MONTHS[mo - 1]} ${yr}`;
      const fee = safeNum(assign.monthlyFee, 0);
      const { paid, discount } = getStudentMonthTransportAccounting(studentId, moStr);
      const bal = Math.max(0, fee - discount - paid);
      prevDues += bal;

      if (mo === 12) {
        curKey = (yr + 1) * 100 + 1;
      } else {
        curKey = yr * 100 + (mo + 1);
      }
    }
  }
  return prevDues;
}

// School Logo Data URI Helper (Neutral default SVG emblem)
const DEFAULT_SCHOOL_LOGO_DATA_URI = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyMDAgMjAwIiB3aWR0aD0iMTAwJSIgaGVpZ2h0PSIxMDAlIj4KICA8ZGVmcz4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iY3Jlc3RHcmFkIiB4MT0iMCUiIHkxPSIwJSIgeDI9IjEwMCUiIHkyPSIxMDAlIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwJSIgc3RvcC1jb2xvcj0iIzFlM2E4YSIgLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjMGYxNzJhIiAvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iZ29sZEdyYWQiIHgxPSIwJSIgeTE9IjAlIiB4Mj0iMTAwJSIgeTI9IjEwMCUiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjZmJiZjI0IiAvPgogICAgICA8c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiNkOTc3MDYiIC8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogICAgPGZpbHRlciBpZD0ic2hhZG93IiB4PSItMTAlIiB5PSItMTAlIiB3aWR0aD0iMTIwJSIgaGVpZ2h0PSIxMjAlIj4KICAgICAgPGZlRHJvcFNoYWRvdyBkeD0iMCIgZHk9IjIiIHN0ZERldmlhdGlvbj0iMyIgZmxvb2Qtb3BhY2l0eT0iMC4yNSIvPgogICAgPC9maWx0ZXI+CiAgPC9kZWZzPgoKICA8IS0tIE91dGVyIFJpbmcgLS0+CiAgPGNpcmNsZSBjeD0iMTAwIiBjeT0iMTAwIiByPSI5NCIgZmlsbD0idXJsKCNjcmVzdEdyYWQpIiBzdHJva2U9InVybCgjZ29sZEdyYWQpIiBzdHJva2Utd2lkdGg9IjQiIGZpbHRlcj0idXJsKCNzaGFkb3cpIiAvPgogIDxjaXJjbGUgY3g9IjEwMCIgY3k9IjEwMCIgcj0iODYiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZmZmZmZiIgc3Ryb2tlLXdpZHRoPSIxLjUiIHN0cm9rZS1kYXNoYXJyYXk9IjMsMyIgb3BhY2l0eT0iMC42IiAvPgoKICA8IS0tIElubmVyIENpcmNsZSBTaGllbGQgLS0+CiAgPGNpcmNsZSBjeD0iMTAwIiBjeT0iMTAwIiByPSI3NiIgZmlsbD0iIzFlMjkzYiIgc3Ryb2tlPSJ1cmwoI2dvbGRHcmFkKSIgc3Ryb2tlLXdpZHRoPSIyIiAvPgoKICA8IS0tIFN0YXJzIG9mIEV4Y2VsbGVuY2UgLS0+CiAgPGcgZmlsbD0iI2ZiYmYyNCI+CiAgICA8IS0tIENlbnRlciBUb3AgU3RhciAtLT4KICAgIDxwYXRoIGQ9Ik0gMTAwIDMyIEwgMTAyIDM4IEwgMTA4IDM4IEwgMTAzIDQyIEwgMTA1IDQ4IEwgMTAwIDQ0IEwgOTUgNDggTCA5NyA0MiBMIDkyIDM4IEwgOTggMzggWiIgLz4KICAgIDwhLS0gTGVmdCBTdGFyIC0tPgogICAgPHBhdGggZD0iTSA2OCA0NCBMIDY5LjUgNDguNSBMIDc0IDQ4LjUgTCA3MC41IDUxLjUgTCA3MiA1NiBMIDY4IDUzIEwgNjQgNTYgTCA2NS41IDUxLjUgTCA2MiA0OC41IEwgNjYuNSA0OC41IFoiIC8+CiAgICA8IS0tIFJpZ2h0IFN0YXIgLS0+CiAgICA8cGF0aCBkPSJNIDEzMiA0NCBMIDEzMy41IDQ4LjUgTCAxMzggNDguNSBMIDEzNC41IDUxLjUgTCAxMzYgNTYgTCAxMzIgNTMgTCAxMjggNTYgTCAxMjkuNSA1MS41IEwgMTI2IDQ4LjUgTCAxMzAuNSA0OC41IFoiIC8+CiAgPC9nPgoKICA8IS0tIEdyYWR1YXRpb24gQ2FwIChNb3J0YXJib2FyZCkgLS0+CiAgPGcgaWQ9ImdyYWQtY2FwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMDAsIDc4KSI+CiAgICA8IS0tIENhcCBEaWFtb25kIFRvcCAtLT4KICAgIDxwb2x5Z29uIHBvaW50cz0iMCwtMTggNDIsLTMgMCwxMiAtNDIsLTMiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2UyZThmMCIgc3Ryb2tlLXdpZHRoPSIxIiAvPgogICAgPCEtLSBDYXAgU2t1bGwgQmFzZSAtLT4KICAgIDxwYXRoIGQ9Ik0gLTIyLDQgTCAtMjIsMTQgQyAtMjIsMjMgMjIsMjMgMjIsMTQgTCAyMiw0IFoiIGZpbGw9IiNjYmQ1ZTEiIC8+CiAgICA8IS0tIFRhc3NlbCBCdXR0b24gLS0+CiAgICA8Y2lyY2xlIGN4PSIwIiBjeT0iLTMiIHI9IjMiIGZpbGw9IiNmYmJmMjQiIC8+CiAgICA8IS0tIFRhc3NlbCBSaWJib24gJiBGcmluZ2UgLS0+CiAgICA8cGF0aCBkPSJNIDAsLTMgQyAxOCwzIDI4LDEyIDMwLDIyIiBmaWxsPSJub25lIiBzdHJva2U9IiNmYmJmMjQiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiAvPgogICAgPHBvbHlnb24gcG9pbnRzPSIyOCwyMiAzMiwyMiAzMywzMCAyNywzMCIgZmlsbD0iI2ZiYmYyNCIgLz4KICA8L2c+CgogIDwhLS0gT3BlbiBCb29rIFN5bWJvbCBvZiBLbm93bGVkZ2UgLS0+CiAgPGcgaWQ9Im9wZW4tYm9vayIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTAwLCAxMzQpIiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiMwZjE3MmEiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPgogICAgPCEtLSBTcGluZSBDZW50cmFsIEJhc2UgLS0+CiAgICA8cGF0aCBkPSJNIDAsLTE4IEwgMCw4IiBzdHJva2U9IiNjYmQ1ZTEiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiAvPgogICAgPCEtLSBMZWZ0IFBhZ2UgLS0+CiAgICA8cGF0aCBkPSJNIDAsLTE2IEMgLTE4LC0yNCAtMzYsLTIyIC00NiwtMTYgTCAtNDYsNiBDIC0zNiwwIC0xOCwtMiAwLDYgWiIgZmlsbD0iI2Y4ZmFmYyIgc3Ryb2tlPSIjY2JkNWUxIiBzdHJva2Utd2lkdGg9IjEuNSIgLz4KICAgIDwhLS0gUmlnaHQgUGFnZSAtLT4KICAgIDxwYXRoIGQ9Ik0gMCwtMTYgQyAxOCwtMjQgMzYsLTIyIDQ2LC0xNiBMIDQ2LDYgQyAzNiwwIDE4LC0yIDAsNiBaIiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNjYmQ1ZTEiIHN0cm9rZS13aWR0aD0iMS41IiAvPgogICAgPCEtLSBQYWdlIFJ1bGluZyBMaW5lcyAoTGVmdCkgLS0+CiAgICA8bGluZSB4MT0iLTEwIiB5MT0iLTEwIiB4Mj0iLTM4IiB5Mj0iLTYiIHN0cm9rZT0iIzk0YTNiOCIgc3Ryb2tlLXdpZHRoPSIxLjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgLz4KICAgIDxsaW5lIHgxPSItMTAiIHkxPSItMyIgeDI9Ii0zOCIgeTI9IjEiIHN0cm9rZT0iIzk0YTNiOCIgc3Ryb2tlLXdpZHRoPSIxLjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgLz4KICAgIDxsaW5lIHgxPSItMTAiIHkxPSI0IiB4Mj0iLTM0IiB5Mj0iNyIgc3Ryb2tlPSIjOTRhM2I4IiBzdHJva2Utd2lkdGg9IjEuNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiAvPgogICAgPCEtLSBQYWdlIFJ1bGluZyBMaW5lcyAoUmlnaHQpIC0tPgogICAgPGxpbmUgeDE9IjEwIiB5MT0iLTEwIiB4Mj0iMzgiIHkyPSItNiIgc3Ryb2tlPSIjOTRhM2I4IiBzdHJva2Utd2lkdGg9IjEuNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiAvPgogICAgPGxpbmUgeDE9IjEwIiB5MT0iLTMiIHgyPSIzOCIgeTI9IjEiIHN0cm9rZT0iIzk0YTNiOCIgc3Ryb2tlLXdpZHRoPSIxLjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgLz4KICAgIDxsaW5lIHgxPSIxMCIgeTE9IjQiIHgyPSIzNCIgeTI9IjciIHN0cm9rZT0iIzk0YTNiOCIgc3Ryb2tlLXdpZHRoPSIxLjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgLz4KICA8L2c+CgogIDwhLS0gTGF1cmVsIC8gT2xpdmUgR2FybGFuZCBCYXNlIC0tPgogIDxnIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZiYmYyNCIgc3Ryb2tlLXdpZHRoPSIxLjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgb3BhY2l0eT0iMC44NSI+CiAgICA8cGF0aCBkPSJNIDQ1IDE0MCBDIDQwIDE1NiA1NSAxNjggNzUgMTcxIiAvPgogICAgPHBhdGggZD0iTSAxNTUgMTQwIEMgMTYwIDE1NiAxNDUgMTY4IDEyNSAxNzEiIC8+CiAgICA8Y2lyY2xlIGN4PSIxMDAiIGN5PSIxNzIiIHI9IjMiIGZpbGw9IiNmYmJmMjQiIC8+CiAgPC9nPgo8L3N2Zz4K';

function getSchoolLogoDataUri() {
  if (DB && DB.settings && DB.settings.schoolLogo && String(DB.settings.schoolLogo).startsWith('data:image/')) {
    return DB.settings.schoolLogo;
  }
  return DEFAULT_SCHOOL_LOGO_DATA_URI;
}

function getAuthoritativeActiveSession() {
  let sess = (typeof getActiveAcademicSession === 'function') ? getActiveAcademicSession() : '';
  if (!sess && typeof determineActiveAcademicSession === 'function') {
    const det = determineActiveAcademicSession();
    sess = (det && det.activeSessionName) || '';
  }
  return sess || '2026–27';
}

// ============================================================
// PAGE INITIALIZATION & FILTERS
// ============================================================

function initTransportPage() {
  if (!DB.transport) {
    DB.transport = { stops: [], assignments: {}, payments: [], nextReceiptSeq: 1 };
  }

  // Authoritative session detection (cannot be manually overridden)
  transportState.activeSession = getAuthoritativeActiveSession();

  // Set default month to current local date month (e.g. "October 2026")
  const sessionMonths = getTransportAcademicMonths(transportState.activeSession);
  if (!transportState.activeMonth || !sessionMonths.includes(transportState.activeMonth)) {
    const now = new Date();
    const curMoName = SYS_MONTHS[now.getMonth()];
    const curYr = now.getFullYear();
    const candidate = `${curMoName} ${curYr}`;
    transportState.activeMonth = sessionMonths.includes(candidate) ? candidate : sessionMonths[0];
  }

  populateTransportFilterDropdowns();
  populateStopEffectiveMonthDropdown();
  populateAssignModalDropdowns();
  renderTransportLedger();
}

function populateStopEffectiveMonthDropdown() {
  const effEl = document.getElementById('tr_effective_from');
  if (!effEl) return;
  effEl.innerHTML = '';
  const months = getTransportAcademicMonths(transportState.activeSession);
  months.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    if (m === transportState.activeMonth) opt.selected = true;
    effEl.appendChild(opt);
  });
}

function populateTransportFilterDropdowns() {
  // 1. Session Badge and Hidden Input (Authoritative Active Session)
  const sessBadge = document.getElementById('tr_active_session_badge');
  if (sessBadge) {
    sessBadge.textContent = transportState.activeSession;
  }
  const sessEl = document.getElementById('tr_f_session');
  if (sessEl) {
    sessEl.value = transportState.activeSession;
  }

  // 2. Month Dropdown
  const moEl = document.getElementById('tr_f_month');
  if (moEl) {
    moEl.innerHTML = '';
    const months = getTransportAcademicMonths(transportState.activeSession);
    months.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (m === transportState.activeMonth) opt.selected = true;
      moEl.appendChild(opt);
    });
  }

  // 3. Class Dropdown
  const clsEl = document.getElementById('tr_f_class');
  if (clsEl) {
    clsEl.innerHTML = '<option value="all">All Classes</option>';
    CLASSES.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = (c === 'NC' ? 'Nursery' : (c === 'LKG' || c === 'UKG' ? c : 'Class ' + c));
      if (c === transportState.activeClass) opt.selected = true;
      clsEl.appendChild(opt);
    });
  }

  // 4. Status Dropdown
  const stEl = document.getElementById('tr_f_status');
  if (stEl) {
    stEl.value = transportState.activeStatus;
  }

  // 5. Stop Dropdown
  const stopEl = document.getElementById('tr_f_stop');
  if (stopEl) {
    stopEl.innerHTML = '<option value="all">All Stops</option>';
    const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
    stops.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s.name;
      opt.textContent = s.name + (s.active === false ? ' (Inactive)' : '');
      if (s.name === transportState.activeStop) opt.selected = true;
      stopEl.appendChild(opt);
    });
  }
}

function applyTransportFilters() {
  const sessEl = document.getElementById('tr_f_session');
  const moEl = document.getElementById('tr_f_month');
  const clsEl = document.getElementById('tr_f_class');
  const stEl = document.getElementById('tr_f_status');
  const stopEl = document.getElementById('tr_f_stop');

  const oldSession = transportState.activeSession;
  if (sessEl) transportState.activeSession = sessEl.value;
  if (sessEl && sessEl.value !== oldSession) {
    const sessionMonths = getTransportAcademicMonths(transportState.activeSession);
    transportState.activeMonth = sessionMonths[0];
    populateTransportFilterDropdowns();
    populateStopEffectiveMonthDropdown();
  } else {
    if (moEl) transportState.activeMonth = moEl.value;
  }

  if (clsEl) transportState.activeClass = clsEl.value;
  if (stEl) transportState.activeStatus = stEl.value;
  if (stopEl) transportState.activeStop = stopEl.value;

  transportState.isDefaultView = (
    transportState.activeClass === 'all' &&
    transportState.activeStatus === 'all' &&
    transportState.activeStop === 'all' &&
    !transportState.quickSearch
  );

  renderTransportLedger();
}

function resetTransportFilters() {
  transportState.activeSession = getAuthoritativeActiveSession();
  const sessionMonths = getTransportAcademicMonths(transportState.activeSession);
  const now = new Date();
  const curMoName = SYS_MONTHS[now.getMonth()];
  const curYr = now.getFullYear();
  const candidate = `${curMoName} ${curYr}`;
  transportState.activeMonth = sessionMonths.includes(candidate) ? candidate : sessionMonths[0];

  transportState.activeClass = 'all';
  transportState.activeStatus = 'all';
  transportState.activeStop = 'all';
  transportState.quickSearch = '';
  transportState.isDefaultView = true;

  const qs = document.getElementById('tr_quick_search');
  if (qs) qs.value = '';

  populateTransportFilterDropdowns();
  populateStopEffectiveMonthDropdown();
  renderTransportLedger();
}

function onTransportQuickSearch(query) {
  transportState.quickSearch = (query || '').trim().toLowerCase();
  transportState.isDefaultView = !transportState.quickSearch && transportState.activeClass === 'all' && transportState.activeStatus === 'all' && transportState.activeStop === 'all';
  renderTransportLedger();
}

// Build transport ledger rows for active month
function buildTransportLedgerRows() {
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const activeStudents = getActiveTransportStudents();
  const rows = [];
  const curMonthSortKey = getFeeMonthSortKey(getCurrentMonthKey());
  const activeMonthSortKey = getFeeMonthSortKey(transportState.activeMonth);

  activeStudents.forEach(st => {
    const assign = assignments[st.id];
    if (!assign) return;

    // Check if assignment covers the active month
    const coversMonth = isMonthInAssignmentPeriod(transportState.activeMonth, assign.effectiveFrom, assign.stoppedAt, assign.active);
    if (!coversMonth && !assign.active) return;

    const monthlyFee = coversMonth ? safeNum(assign.monthlyFee, 0) : 0;
    const { paid, discount } = getStudentMonthTransportAccounting(st.id, transportState.activeMonth);
    const isFutureActiveMonth = activeMonthSortKey > curMonthSortKey;
    const due = (coversMonth && !isFutureActiveMonth) ? Math.max(0, monthlyFee - discount - paid) : 0;
    
    // Total outstanding amount across all sessions (previous + current) & pending month range
    const { totalOutstanding: sessionDue, pendingMonths } = getStudentTotalOutstandingTransportDues(st.id, transportState.activeSession, transportState.activeMonth);
    const pendingRangeText = formatCompactTransportMonthRangeShort(pendingMonths);
    const prevDues = safeNum(getStudentPreviousSessionTransportDues(st.id, transportState.activeSession), 0);

    let status = 'Due';
    if (!coversMonth) {
      status = 'Not Applicable';
    } else if (due === 0 && (paid > 0 || discount >= monthlyFee)) {
      status = 'Paid';
    } else if (isFutureActiveMonth && paid === 0) {
      status = 'Upcoming';
    } else if (paid > 0 && due > 0) {
      status = 'Partial';
    }

    const stClass = st.cls + (st.section ? ' ' + st.section : '');

    rows.push({
      id: st.id,
      studentId: st.id,
      name: st.name,
      admNo: st.admno,
      class: stClass,
      rawClass: st.cls,
      pickup: assign.pickupStopName || '-',
      drop: assign.dropStopName || '-',
      monthlyFee,
      paid,
      discount,
      due,                  // This Month Due (only active selected month)
      sessionDue,           // Session Due (total outstanding across all sessions)
      pendingMonths,
      pendingRangeText,
      prevDues,
      status,
      active: assign.active,
      effectiveFrom: assign.effectiveFrom,
      stoppedAt: assign.stoppedAt
    });
  });

  return rows;
}

function renderTransportLedger() {
  const titleEl = document.getElementById('tr_ledger_title');
  if (titleEl) {
    titleEl.textContent = `Student Transport Ledger (${transportState.activeMonth || 'October 2026'})`;
  }

  const tbody = document.getElementById('tr_ledger_tbody');
  if (!tbody) return;

  const allRows = buildTransportLedgerRows();

  // Filter rows
  const filtered = allRows.filter(row => {
    // Class filter
    if (transportState.activeClass !== 'all') {
      if (row.rawClass !== transportState.activeClass && row.class !== transportState.activeClass) {
        return false;
      }
    }

    // Status filter
    if (transportState.activeStatus !== 'all') {
      if (row.status.toLowerCase() !== transportState.activeStatus.toLowerCase()) {
        return false;
      }
    }

    // Stop filter
    if (transportState.activeStop !== 'all') {
      const stp = transportState.activeStop.toLowerCase();
      const pMatch = String(row.pickup || '').toLowerCase() === stp;
      const dMatch = String(row.drop || '').toLowerCase() === stp;
      if (!pMatch && !dMatch) return false;
    }

    // Quick search filter
    if (transportState.quickSearch) {
      const q = transportState.quickSearch;
      const nMatch = String(row.name || '').toLowerCase().includes(q);
      const aMatch = String(row.admNo || '').toLowerCase().includes(q);
      const cMatch = String(row.class || '').toLowerCase().includes(q);
      if (!nMatch && !aMatch && !cMatch) return false;
    }

    return true;
  });

  // Render rows
  if (allRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;padding:36px 20px;color:#64748b;font-size:13px">
      No students currently assigned to transport. Click "<strong>Assign / Update Student</strong>" to assign a student.
    </td></tr>`;
  } else if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;padding:36px 20px;color:#64748b;font-size:13px">
      No student transport records match the selected filters.
    </td></tr>`;
  } else {
    tbody.innerHTML = filtered.map((row, idx) => {
      let badgeClass = 'tr-badge-due';
      if (row.status === 'Paid') badgeClass = 'tr-badge-paid';
      else if (row.status === 'Partial') badgeClass = 'tr-badge-partial';
      else if (row.status === 'Upcoming') badgeClass = 'tr-badge-upcoming';
      else if (row.status === 'Not Applicable') badgeClass = 'tr-badge-na';

      return `<tr>
        <td style="color:#64748b;font-weight:600">${idx + 1}</td>
        <td style="font-weight:700;color:#0f172a">${escapeHtml(row.name)}</td>
        <td style="color:#475569;font-weight:600">${escapeHtml(row.admNo)}</td>
        <td style="color:#475569">${escapeHtml(row.class)}</td>
        <td style="color:#1e293b">${escapeHtml(row.pickup || '-')}</td>
        <td class="text-right" style="font-weight:600">${safeCurrency(row.monthlyFee)}</td>
        <td class="text-right" style="font-weight:600;color:#16a34a">${safeCurrency(row.paid)}</td>
        <td class="text-right" style="font-weight:700;color:${row.due > 0 ? '#c0392b' : '#1e293b'}">${safeCurrency(row.due)}</td>
        <td class="text-right" style="font-weight:600;color:${row.sessionDue > 0 ? '#c0392b' : '#64748b'}">
          <div>${safeCurrency(row.sessionDue)}</div>
          ${row.sessionDue > 0 && row.pendingRangeText && row.pendingRangeText !== '-' ? `<div style="font-size:10.5px;color:#64748b;font-weight:500;margin-top:1px">${escapeHtml(row.pendingRangeText)}</div>` : ''}
        </td>
        <td class="text-center"><span class="tr-badge ${badgeClass}">${row.status}</span></td>
        <td class="text-center">
          <div class="tr-actions-cell" style="justify-content:center">
            <button class="btn bp bsm" onclick="openCollectTransportModal(${row.id})" style="padding:4px 10px;font-size:11.5px">Collect Fee</button>
            <button class="btn bo bsm" onclick="openStudentTransportDetailsModal(${row.id})" title="Student Actions" style="padding:4px 8px;font-size:11.5px;font-weight:700">•••</button>
          </div>
        </td>
      </tr>`;
    }).join('');
  }

  // Update Summary Cards
  renderTransportSummaryCards(filtered);

  // Auto-refresh Pending Dues or Collection Details modals if they are open
  const pendM = document.getElementById('modalTransportPendingDues');
  if (pendM && pendM.classList.contains('show')) {
    renderTransportPendingDues();
  }
  const collM = document.getElementById('modalTransportCollectionDetails');
  if (collM && collM.classList.contains('show')) {
    renderTransportCollectionDetails();
  }
}

function renderTransportSummaryCards(filteredList) {
  const colEl = document.getElementById('tr_stat_collected');
  const colSubEl = document.getElementById('tr_stat_collected_sub');
  const dueEl = document.getElementById('tr_stat_pending');
  const dueSubEl = document.getElementById('tr_stat_pending_sub');
  const stEl = document.getElementById('tr_stat_students');
  const stopsEl = document.getElementById('tr_stat_stops');

  const moShort = (transportState.activeMonth || 'October 2026').replace(/(\w{3})\w*\s*(\d{4})/, '$1 $2');
  const clsLabel = transportState.activeClass === 'all' ? 'All Classes' : (transportState.activeClass === 'NC' ? 'Nursery' : 'Class ' + transportState.activeClass);
  const subText = `(${moShort} • ${clsLabel})`;

  const totalCollected = filteredList.reduce((acc, r) => acc + safeNum(r.paid, 0), 0);
  const totalDue = filteredList.reduce((acc, r) => acc + safeNum(r.due, 0), 0);
  const activeCount = filteredList.length;
  const activeStops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops.filter(s => s.active !== false).length : 0;

  if (colEl) colEl.textContent = safeCurrency(totalCollected);
  if (colSubEl) colSubEl.textContent = subText;
  if (dueEl) dueEl.textContent = safeCurrency(totalDue);
  if (dueSubEl) dueSubEl.textContent = subText;
  if (stEl) stEl.textContent = String(activeCount);
  if (stopsEl) stopsEl.textContent = String(activeStops);
}

// ============================================================
// MODAL 1: MANAGE STOPS
// ============================================================

function openManageStopsModal() {
  populateStopEffectiveMonthDropdown();
  resetTransportStopForm();
  renderTransportStopsTable();
  openM('modalManageStops');
}

function renderTransportStopsTable() {
  const tbody = document.getElementById('tr_stops_tbody');
  const countEl = document.getElementById('tr_stops_list_count');
  const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];

  if (countEl) countEl.textContent = String(stops.length);
  if (!tbody) return;

  if (stops.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:24px;color:#64748b;font-size:12px">No transport stops configured yet. Use the form above to add your first stop.</td></tr>`;
    return;
  }

  tbody.innerHTML = stops.map(s => {
    const isActive = s.active !== false;
    const statusBadge = isActive
      ? `<span class="tr-badge tr-badge-paid">Active</span>`
      : `<span class="tr-badge tr-badge-due">Inactive</span>`;
    const toggleLabel = isActive ? 'Deactivate' : 'Activate';

    return `<tr>
      <td style="font-weight:700;color:#0f172a">${escapeHtml(s.name)}</td>
      <td style="color:#475569">${escapeHtml(s.route || '-')}</td>
      <td class="text-right">${s.distance ? Number(s.distance) + ' km' : '-'}</td>
      <td class="text-right" style="font-weight:700;color:var(--red)">₹ ${Number(s.fee).toLocaleString('en-IN')}</td>
      <td style="color:#64748b">${escapeHtml(s.effectiveFrom || s.effective || '-')}</td>
      <td class="text-center">${statusBadge}</td>
      <td class="text-center">
        <div style="display:flex;align-items:center;justify-content:center;gap:6px">
          <button class="btn bo bsm" onclick="editTransportStop('${s.id}')" style="padding:2px 8px;font-size:11px">Edit</button>
          <button class="btn bo bsm" onclick="toggleTransportStop('${s.id}')" style="padding:2px 8px;font-size:11px">${toggleLabel}</button>
          <button class="btn bd bsm" onclick="deleteTransportStop('${s.id}')" style="padding:2px 8px;font-size:11px">Delete</button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function resetTransportStopForm() {
  const nameEl = document.getElementById('tr_stop_name');
  const routeEl = document.getElementById('tr_route_name');
  const distEl = document.getElementById('tr_distance');
  const feeEl = document.getElementById('tr_monthly_fee');
  const effEl = document.getElementById('tr_effective_from');
  const actEl = document.getElementById('tr_stop_active');
  const actLbl = document.getElementById('tr_stop_active_label');
  const editIdEl = document.getElementById('tr_stop_edit_id');
  const titleEl = document.getElementById('tr_stop_form_title');
  const btnSave = document.getElementById('tr_btn_save_stop');
  const btnReset = document.getElementById('tr_btn_reset_stop_form');

  if (nameEl) nameEl.value = '';
  if (routeEl) routeEl.value = '';
  if (distEl) distEl.value = '';
  if (feeEl) feeEl.value = '';
  if (effEl) effEl.value = transportState.activeMonth || 'October 2026';
  if (actEl) actEl.checked = true;
  if (actLbl) actLbl.textContent = 'Active';
  if (editIdEl) editIdEl.value = '';
  if (titleEl) titleEl.textContent = 'Add New Transport Stop';
  if (btnSave) btnSave.textContent = 'Save Stop';
  if (btnReset) btnReset.style.display = 'none';
}

function editTransportStop(stopId) {
  const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
  const s = stops.find(x => x.id === stopId);
  if (!s) return;

  const nameEl = document.getElementById('tr_stop_name');
  const routeEl = document.getElementById('tr_route_name');
  const distEl = document.getElementById('tr_distance');
  const feeEl = document.getElementById('tr_monthly_fee');
  const effEl = document.getElementById('tr_effective_from');
  const actEl = document.getElementById('tr_stop_active');
  const actLbl = document.getElementById('tr_stop_active_label');
  const editIdEl = document.getElementById('tr_stop_edit_id');
  const titleEl = document.getElementById('tr_stop_form_title');
  const btnSave = document.getElementById('tr_btn_save_stop');
  const btnReset = document.getElementById('tr_btn_reset_stop_form');

  if (nameEl) nameEl.value = s.name || '';
  if (routeEl) routeEl.value = s.route || '';
  if (distEl) distEl.value = s.distance || '';
  if (feeEl) feeEl.value = s.fee || '';
  if (effEl) effEl.value = s.effectiveFrom || s.effective || transportState.activeMonth;
  if (actEl) actEl.checked = s.active !== false;
  if (actLbl) actLbl.textContent = (s.active !== false) ? 'Active' : 'Inactive';
  if (editIdEl) editIdEl.value = s.id;
  if (titleEl) titleEl.textContent = `Edit Stop: ${s.name}`;
  if (btnSave) btnSave.textContent = 'Update Stop';
  if (btnReset) btnReset.style.display = 'inline-block';
}

function saveTransportStop() {
  const name = (document.getElementById('tr_stop_name')?.value || '').trim();
  const route = (document.getElementById('tr_route_name')?.value || '').trim();
  const distance = parseFloat(document.getElementById('tr_distance')?.value) || 0;
  const fee = parseFloat(document.getElementById('tr_monthly_fee')?.value) || 0;
  const effective = (document.getElementById('tr_effective_from')?.value || '').trim();
  const active = !!document.getElementById('tr_stop_active')?.checked;
  const editId = (document.getElementById('tr_stop_edit_id')?.value || '').trim();

  if (!name) {
    showToast('Stop Name is required.', 'error');
    return;
  }
  if (fee <= 0) {
    showToast('Monthly Fee must be greater than ₹ 0.', 'error');
    return;
  }

  if (!DB.transport) DB.transport = { stops: [], assignments: {}, payments: [], nextReceiptSeq: 1 };
  if (!Array.isArray(DB.transport.stops)) DB.transport.stops = [];

  // Check duplicate stop name (case-insensitive) excluding the stop currently being edited
  const isDuplicate = DB.transport.stops.some(s => s.id !== editId && s.name.trim().toLowerCase() === name.toLowerCase());
  if (isDuplicate) {
    showToast(`A stop with the name "${name}" already exists.`, 'error');
    return;
  }

  if (editId) {
    const idx = DB.transport.stops.findIndex(s => s.id === editId);
    if (idx >= 0) {
      DB.transport.stops[idx] = {
        ...DB.transport.stops[idx],
        name,
        route,
        distance,
        fee,
        effectiveFrom: effective,
        active
      };
    }
  } else {
    DB.transport.stops.push({
      id: 'stop_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      name,
      route,
      distance,
      fee,
      effectiveFrom: effective || transportState.activeMonth,
      active
    });
  }

  saveDB(true);
  resetTransportStopForm();
  renderTransportStopsTable();
  populateTransportFilterDropdowns();
  populateAssignModalDropdowns();
  renderTransportLedger();
  showToast(`Transport stop "${name}" saved successfully!`, 'success');
}

function toggleTransportStop(stopId) {
  if (!DB.transport || !Array.isArray(DB.transport.stops)) return;
  const stop = DB.transport.stops.find(s => s.id === stopId);
  if (!stop) return;

  stop.active = (stop.active === false);
  saveDB(true);
  renderTransportStopsTable();
  populateTransportFilterDropdowns();
  populateAssignModalDropdowns();
  renderTransportLedger();
  showToast(`Stop "${stop.name}" is now ${stop.active ? 'Active' : 'Inactive'}.`, 'success');
}

function deleteTransportStop(stopId) {
  if (!DB.transport || !Array.isArray(DB.transport.stops)) return;
  const stop = DB.transport.stops.find(s => s.id === stopId);
  if (!stop) return;

  // Deletion safety: Check student assignments
  const assignments = DB.transport.assignments || {};
  const assignedStudents = Object.values(assignments).filter(a =>
    a && (a.pickupStopId === stopId || a.dropStopId === stopId ||
    (a.pickupStopName && a.pickupStopName.toLowerCase() === stop.name.toLowerCase()) ||
    (a.dropStopName && a.dropStopName.toLowerCase() === stop.name.toLowerCase()))
  );

  // Deletion safety: Check payment history
  const payments = Array.isArray(DB.transport.payments) ? DB.transport.payments : [];
  const referencedPayments = payments.filter(p =>
    (p.pickup && p.pickup.toLowerCase() === stop.name.toLowerCase()) ||
    (p.drop && p.drop.toLowerCase() === stop.name.toLowerCase())
  );

  if (assignedStudents.length > 0 || referencedPayments.length > 0) {
    const reasons = [];
    if (assignedStudents.length > 0) reasons.push(`${assignedStudents.length} student(s)`);
    if (referencedPayments.length > 0) reasons.push(`${referencedPayments.length} payment record(s)`);
    alert(`Cannot delete stop "${stop.name}" because it is currently assigned to or referenced in: ${reasons.join(' and ')}.\n\nPlease deactivate the stop instead to prevent new assignments without corrupting existing records.`);
    return;
  }

  if (!confirm(`Are you sure you want to permanently delete stop "${stop.name}"?`)) {
    return;
  }

  DB.transport.stops = DB.transport.stops.filter(s => s.id !== stopId);
  saveDB(true);
  renderTransportStopsTable();
  populateTransportFilterDropdowns();
  populateAssignModalDropdowns();
  renderTransportLedger();
  showToast(`Transport stop "${stop.name}" deleted successfully.`, 'success');
}

// ============================================================
// MODAL 2: ASSIGN / UPDATE STUDENT TRANSPORT
// ============================================================

function populateAssignModalDropdowns() {
  // Populate class filter
  const clsFilter = document.getElementById('tr_assign_class_filter');
  if (clsFilter && clsFilter.options.length <= 1) {
    clsFilter.innerHTML = '<option value="all">All Classes</option>';
    CLASSES.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = (c === 'NC' ? 'Nursery' : (c === 'LKG' || c === 'UKG' ? c : 'Class ' + c));
      clsFilter.appendChild(opt);
    });
  }

  // Active stops for dropdowns
  const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
  const activeStops = stops.filter(s => s.active !== false);

  const sSelect = document.getElementById('tr_assign_stop');
  const pSelect = document.getElementById('tr_assign_pickup_stop');
  const dSelect = document.getElementById('tr_assign_drop_stop');

  [sSelect, pSelect, dSelect].forEach(sel => {
    if (!sel) return;
    sel.innerHTML = '';
    if (activeStops.length === 0) {
      sel.innerHTML = '<option value="">No active stops configured</option>';
    } else {
      activeStops.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = `${s.name} (₹ ${s.fee}/month)`;
        sel.appendChild(opt);
      });
    }
  });

  // Effective Month dropdown
  const effSelect = document.getElementById('tr_assign_effective_from');
  if (effSelect) {
    effSelect.innerHTML = '';
    const sessionMonths = getTransportAcademicMonths(transportState.activeSession);
    sessionMonths.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (m === transportState.activeMonth) opt.selected = true;
      effSelect.appendChild(opt);
    });
  }

  // Hidden student select for backward compatibility
  const stSelect = document.getElementById('tr_assign_student');
  if (stSelect) {
    stSelect.innerHTML = '';
    const activeStudents = getActiveTransportStudents();
    activeStudents.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s.id;
      const clsText = s.cls + (s.section ? ' ' + s.section : '');
      opt.textContent = `${s.name} (${s.admno}) - Class ${clsText}`;
      stSelect.appendChild(opt);
    });
  }

  renderAssignStudentList();
}

function onAssignStudentFilterInput() {
  transportState.assignSearch = (document.getElementById('tr_assign_search_input')?.value || '').trim().toLowerCase();
  transportState.assignClassFilter = (document.getElementById('tr_assign_class_filter')?.value || 'all').trim();
  transportState.assignStatusFilter = (document.getElementById('tr_assign_status_filter')?.value || 'all').trim();
  renderAssignStudentList();
}

function onAssignStudentSearchInput() {
  onAssignStudentFilterInput();
}

function onAssignStudentFilterChange() {
  onAssignStudentFilterInput();
}

function renderAssignStudentList() {
  const listEl = document.getElementById('tr_assign_student_list');
  const countEl = document.getElementById('tr_assign_student_list_count');
  if (!listEl) return;

  const activeStudents = getActiveTransportStudents();
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};

  const filtered = activeStudents.filter(s => {
    // Class filter (strict normalized match)
    if (transportState.assignClassFilter && transportState.assignClassFilter !== 'all') {
      const sCls = String(s.cls || '').trim().toLowerCase();
      const fCls = String(transportState.assignClassFilter).trim().toLowerCase();
      if (sCls !== fCls) return false;
    }

    // Status filter
    const assign = assignments[s.id];
    const isAssigned = !!(assign && assign.active);
    if (transportState.assignStatusFilter === 'assigned' && !isAssigned) return false;
    if (transportState.assignStatusFilter === 'unassigned' && isAssigned) return false;

    // Search query
    if (transportState.assignSearch) {
      const q = transportState.assignSearch;
      const nMatch = String(s.name || '').toLowerCase().includes(q);
      const aMatch = String(s.admno || '').toLowerCase().includes(q);
      if (!nMatch && !aMatch) return false;
    }

    return true;
  });

  if (countEl) countEl.textContent = String(filtered.length);
  const totalCountEl = document.getElementById('tr_assign_student_count');
  if (totalCountEl && !countEl) totalCountEl.textContent = `${filtered.length} students`;

  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:20px;text-align:center;color:#64748b;font-size:12px">No matching students found</div>`;
    return;
  }

  const selectedId = transportState.selectedStudentForAssign;

  listEl.innerHTML = filtered.map(s => {
    const assign = assignments[s.id];
    const isAssigned = !!(assign && assign.active);
    const isSelected = selectedId === s.id;
    const badgeHtml = isAssigned
      ? `<span class="tr-badge tr-badge-paid" style="font-size:10.5px;padding:2px 6px">Assigned (₹${assign.monthlyFee})</span>`
      : `<span class="tr-badge tr-badge-due" style="font-size:10.5px;padding:2px 6px;background:#f1f5f9;color:#64748b">Not Assigned</span>`;

    return `
      <div class="tr-st-item ${isSelected ? 'active' : ''}" onclick="selectAssignStudent(${s.id})">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span style="font-weight:700;color:#0f172a;font-size:12.5px">${escapeHtml(s.name)}</span>
          ${badgeHtml}
        </div>
        <div style="font-size:11px;color:#64748b;margin-top:2px">
          Adm: <strong>${escapeHtml(s.admno)}</strong> • Class: <strong>${escapeHtml(s.cls + (s.section ? ' ' + s.section : ''))}</strong>
        </div>
      </div>
    `;
  }).join('');
}

function onAssignStudentSelected() {
  const sid = Number(document.getElementById('tr_assign_student_id')?.value) ||
    Number(document.getElementById('tr_assign_student')?.value) ||
    transportState.selectedStudentForAssign;
  if (sid) selectAssignStudent(sid);
}

function selectAssignStudent(studentId) {
  transportState.selectedStudentForAssign = Number(studentId);
  const student = (DB.students || []).find(s => s.id === Number(studentId));
  if (!student) return;

  // Update hidden inputs for backward compatibility and tests
  const idEl = document.getElementById('tr_assign_student_id');
  if (idEl) idEl.value = String(student.id);
  const stSelect = document.getElementById('tr_assign_student');
  if (stSelect) stSelect.value = String(student.id);

  // Update Left Column Selected Summary
  const nameEl = document.getElementById('tr_assign_selected_name');
  if (nameEl) nameEl.textContent = student.name;
  const metaEl = document.getElementById('tr_assign_selected_meta');
  if (metaEl) {
    const clsStr = student.cls + (student.section ? ' ' + student.section : '');
    const fatherInfo = student.father ? ` • Father: ${student.father}` : '';
    metaEl.textContent = `Adm No: ${student.admno} • Class: ${clsStr}${fatherInfo}`;
  }

  // Update selection UI in the list
  const listEl = document.getElementById('tr_assign_student_list');
  if (listEl) {
    listEl.querySelectorAll('.tr-st-item').forEach(el => el.classList.remove('active'));
    renderAssignStudentList();
  }

  // Render Selected Student Card
  const cardEl = document.getElementById('tr_assign_selected_card');
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[student.id];
  const isAssigned = !!(assign && assign.active);

  if (cardEl) {
    cardEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start">
        <div>
          <div style="font-size:14.5px;font-weight:700;color:#0f172a">${escapeHtml(student.name)}</div>
          <div style="font-size:11.5px;color:#475569;margin-top:2px">
            Adm No: <strong>${escapeHtml(student.admno)}</strong> • Class: <strong>${escapeHtml(student.cls + (student.section ? ' ' + student.section : ''))}</strong>
          </div>
          ${student.father ? `<div style="font-size:11px;color:#64748b">Father: ${escapeHtml(student.father)}</div>` : ''}
          ${student.contact ? `<div style="font-size:11px;color:#64748b">Contact: ${escapeHtml(student.contact)}</div>` : ''}
        </div>
        <div>
          ${isAssigned ? '<span class="tr-badge tr-badge-paid">Currently Assigned</span>' : '<span class="tr-badge tr-badge-due" style="background:#f1f5f9;color:#64748b">Not Assigned</span>'}
        </div>
      </div>
    `;
  }

  // Populate Right Column Form
  const statusBox = document.getElementById('tr_assign_status_box');
  const statusText = document.getElementById('tr_assign_status_text');
  const effSelect = document.getElementById('tr_assign_effective_from');
  const removeBtn = document.getElementById('tr_btn_remove_transport') || document.getElementById('tr_btn_assign_remove');

  if (isAssigned) {
    if (statusBox) statusBox.style.display = 'flex';
    const dropDisplay = (assign.dropStopName && assign.dropStopName !== '-') ? ` / ${assign.dropStopName}` : '';
    if (statusText) {
      statusText.textContent = `Assigned: ${assign.pickupStopName}${dropDisplay} • ₹${assign.monthlyFee}/month (Since ${assign.effectiveFrom || 'Start'})`;
      statusText.style.color = '#16a34a';
    }
    if (removeBtn) removeBtn.style.display = 'inline-block';

    if (assign.type === 'separate') {
      const sepRadio = document.querySelector('input[name="tr_assign_type"][value="separate"]');
      if (sepRadio) sepRadio.checked = true;
      onAssignTypeChanged();

      const pSel = document.getElementById('tr_assign_pickup_stop');
      const dSel = document.getElementById('tr_assign_drop_stop');
      if (pSel && assign.pickupStopId) pSel.value = assign.pickupStopId;
      if (dSel && assign.dropStopId) dSel.value = assign.dropStopId;
    } else {
      const singleRadio = document.querySelector('input[name="tr_assign_type"][value="single"]');
      if (singleRadio) singleRadio.checked = true;
      onAssignTypeChanged();

      const sSel = document.getElementById('tr_assign_stop');
      if (sSel && assign.pickupStopId) sSel.value = assign.pickupStopId;
    }

    if (effSelect && assign.effectiveFrom) {
      effSelect.value = assign.effectiveFrom;
    }
  } else {
    if (statusBox) statusBox.style.display = 'flex';
    if (statusText) {
      statusText.textContent = 'Not Assigned';
      statusText.style.color = '#64748b';
    }
    if (removeBtn) removeBtn.style.display = 'none';
    const singleRadio = document.querySelector('input[name="tr_assign_type"][value="single"]');
    if (singleRadio) singleRadio.checked = true;
    onAssignTypeChanged();
    if (effSelect) effSelect.value = transportState.activeMonth;
  }

  // Assignment History is ALWAYS visible in right column
  const historyBox = document.getElementById('tr_assign_history_box');
  if (historyBox) {
    if (assign && Array.isArray(assign.history) && assign.history.length > 0) {
      historyBox.innerHTML = `<ul style="margin:0 0 0 16px;padding:0;line-height:1.5">` +
        assign.history.slice(-5).reverse().map(h => {
          const dStr = new Date(h.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
          const dropTxt = (h.newDrop && h.newDrop !== '-') ? ` / ${h.newDrop}` : '';
          return `<li><strong>${dStr}</strong>: ${escapeHtml(h.action)} ${h.newPickup ? `(${escapeHtml(h.newPickup)}${dropTxt} - ₹${h.newFee || 0})` : ''}</li>`;
        }).join('') + `</ul>`;
    } else {
      historyBox.innerHTML = `<span style="color:#64748b;font-style:italic">No prior assignment history for this student.</span>`;
    }
  }

  onAssignStopSelected();
}

function openAssignTransportModal(studentId) {
  populateAssignModalDropdowns();

  if (!studentId) {
    const activeStudents = getActiveTransportStudents();
    if (activeStudents.length > 0) studentId = activeStudents[0].id;
  }

  if (studentId) {
    selectAssignStudent(studentId);
  }

  openM('modalAssignTransport');
}

function onAssignTypeChanged() {
  const isSingle = document.querySelector('input[name="tr_assign_type"]:checked')?.value === 'single';
  const singleWrap = document.getElementById('tr_single_stop_wrap');
  const sepWrap = document.getElementById('tr_separate_stops_wrap');

  if (singleWrap) singleWrap.style.display = isSingle ? 'flex' : 'none';
  if (sepWrap) sepWrap.style.display = isSingle ? 'none' : 'flex';

  onAssignStopSelected();
}

function onAssignStopSelected() {
  const isSingle = document.querySelector('input[name="tr_assign_type"]:checked')?.value === 'single';
  const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
  let fee = 0;
  let noteText = '';

  if (isSingle) {
    const stopId = document.getElementById('tr_assign_stop')?.value;
    const s = stops.find(x => x.id === stopId);
    fee = s ? Number(s.fee) : 0;
    noteText = 'Standard single-stop rate applies.';
  } else {
    const pId = document.getElementById('tr_assign_pickup_stop')?.value;
    const dId = document.getElementById('tr_assign_drop_stop')?.value;
    const pStop = stops.find(x => x.id === pId);
    const dStop = stops.find(x => x.id === dId);
    const pFee = pStop ? Number(pStop.fee) : 0;
    const dFee = dStop ? Number(dStop.fee) : 0;

    if (pId && dId && pId === dId) {
      // Same stop selected for pickup & drop: charge single stop rate (no double charge)
      fee = pFee;
      noteText = 'Same stop selected for pickup & drop: single-stop rate applies (never double charged).';
    } else {
      fee = Math.max(pFee, dFee);
      noteText = `Different stops selected: higher stop rate applies (₹ ${pFee} vs ₹ ${dFee}).`;
    }
  }

  const feeDisp = document.getElementById('tr_assign_fee_display');
  if (feeDisp) {
    feeDisp.textContent = `₹ ${Number(fee).toLocaleString('en-IN')}`;
  }

  const noteEl = document.getElementById('tr_assign_fee_note');
  if (noteEl) {
    noteEl.textContent = noteText;
  }
}

function saveStudentTransportAssignment() {
  const sid = transportState.selectedStudentForAssign ||
    Number(document.getElementById('tr_assign_student_id')?.value) ||
    Number(document.getElementById('tr_assign_student')?.value);

  if (!sid) {
    showToast('Please select a student.', 'error');
    return;
  }

  const student = (DB.students || []).find(s => s.id === sid);
  if (!student) {
    showToast('Selected student record not found.', 'error');
    return;
  }

  const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
  const isSingle = document.querySelector('input[name="tr_assign_type"]:checked')?.value === 'single';
  const effective = document.getElementById('tr_assign_effective_from')?.value || transportState.activeMonth;

  let pickupStop = null;
  let dropStop = null;
  let fee = 0;

  if (isSingle) {
    const sId = document.getElementById('tr_assign_stop')?.value;
    pickupStop = stops.find(x => x.id === sId);
    if (!pickupStop) {
      showToast('Please select a valid transport stop.', 'error');
      return;
    }
    fee = Number(pickupStop.fee);
  } else {
    const pId = document.getElementById('tr_assign_pickup_stop')?.value;
    const dId = document.getElementById('tr_assign_drop_stop')?.value;
    pickupStop = stops.find(x => x.id === pId);
    dropStop = stops.find(x => x.id === dId);
    if (!pickupStop || !dropStop) {
      showToast('Please select both pickup and drop stops.', 'error');
      return;
    }
    fee = (pickupStop.id === dropStop.id) ? Number(pickupStop.fee) : Math.max(Number(pickupStop.fee), Number(dropStop.fee));
  }

  if (!DB.transport) DB.transport = { stops: [], assignments: {}, payments: [], nextReceiptSeq: 1 };
  if (!DB.transport.assignments) DB.transport.assignments = {};

  const prev = DB.transport.assignments[sid] || null;
  const historyItem = {
    date: new Date().toISOString(),
    action: prev && prev.active ? 'Updated Assignment' : 'New Assignment',
    prevPickup: prev ? prev.pickupStopName : null,
    prevDrop: prev ? prev.dropStopName : null,
    prevFee: prev ? prev.monthlyFee : null,
    newPickup: pickupStop.name,
    newDrop: isSingle ? '-' : dropStop.name,
    newFee: fee,
    effectiveFrom: effective
  };

  const currentHist = (prev && Array.isArray(prev.history)) ? [...prev.history, historyItem] : [historyItem];

  DB.transport.assignments[sid] = {
    studentId: sid,
    admNo: student.admno,
    name: student.name,
    class: student.cls + (student.section ? ' ' + student.section : ''),
    active: true,
    type: isSingle ? 'single' : 'separate',
    pickupStopId: pickupStop.id,
    pickupStopName: pickupStop.name,
    dropStopId: isSingle ? null : dropStop.id,
    dropStopName: isSingle ? '-' : dropStop.name,
    monthlyFee: fee,
    effectiveFrom: effective,
    stoppedAt: null,
    history: currentHist
  };

  saveDB(true);
  closeM('modalAssignTransport');
  renderTransportLedger();
  showToast(`Transport assignment for ${student.name} saved successfully!`, 'success');
}

function promptRemoveTransport() {
  const sid = transportState.selectedStudentForAssign ||
    Number(document.getElementById('tr_assign_student_id')?.value) ||
    Number(document.getElementById('tr_assign_student')?.value);

  if (!sid) return;

  const student = (DB.students || []).find(s => s.id === sid);
  const stName = student ? student.name : 'this student';

  if (!confirm(`Are you sure you want to stop transport service for ${stName}?\n\nPast billing history and payments will remain safely preserved.`)) {
    return;
  }

  removeStudentTransport(sid, transportState.activeMonth);
}

function removeStudentTransport(studentId, effectiveMonth) {
  if (!DB.transport || !DB.transport.assignments || !DB.transport.assignments[studentId]) return;

  const assign = DB.transport.assignments[studentId];
  assign.active = false;
  assign.stoppedAt = effectiveMonth || transportState.activeMonth;

  if (!Array.isArray(assign.history)) assign.history = [];
  assign.history.push({
    date: new Date().toISOString(),
    action: 'Transport Service Removed',
    stoppedAt: assign.stoppedAt
  });

  saveDB(true);
  closeM('modalAssignTransport');
  closeM('modalStudentTransportDetails');
  renderTransportLedger();
  showToast(`Transport service removed for student. Historical records remain intact.`, 'success');
}

// ============================================================
// MODAL 3: COLLECT TRANSPORT FEE
// ============================================================

function openCollectTransportModal(studentId) {
  if (!studentId) {
    const activeRows = buildTransportLedgerRows();
    if (activeRows.length > 0) studentId = activeRows[0].id;
  }

  if (!studentId) {
    showToast('No students assigned to transport.', 'error');
    return;
  }

  selectCollectStudent(studentId);
  openM('modalCollectTransport');
}

function selectCollectStudent(studentId) {
  const student = (DB.students || []).find(s => s.id === Number(studentId));
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[studentId];

  if (!student || !assign) {
    showToast('Transport assignment not found for this student.', 'error');
    return;
  }

  transportState.selectedStudentForCollect = {
    id: student.id,
    name: student.name,
    admNo: student.admno,
    class: student.cls + (student.section ? ' ' + student.section : ''),
    pickup: assign.pickupStopName || '-',
    drop: assign.dropStopName || '-',
    monthlyFee: Number(assign.monthlyFee) || 0,
    type: assign.type,
    effectiveFrom: assign.effectiveFrom,
    stoppedAt: assign.stoppedAt
  };

  // Populate Switcher Dropdown and Class filter
  populateCollectStudentSwitcher(student.id);



  // Student Details box
  const nameEl = document.getElementById('tr_col_student_name');
  const clsEl = document.getElementById('tr_col_student_class');
  const modeEl = document.getElementById('tr_col_student_mode');
  const stopEl = document.getElementById('tr_col_student_stop');
  const rateEl = document.getElementById('tr_col_student_rate');
  const statusEl = document.getElementById('tr_col_student_status');

  const isSeparate = assign.type === 'separate';
  if (nameEl) nameEl.textContent = `${student.name} (${student.admno})`;
  if (clsEl) clsEl.textContent = `Class: ${student.cls}${student.section ? ' ' + student.section : ''}`;
  if (modeEl) modeEl.textContent = isSeparate ? 'Pickup + Drop (Separate Stops)' : 'Single Stop';
  if (stopEl) stopEl.textContent = isSeparate ? `${assign.pickupStopName} / ${assign.dropStopName}` : assign.pickupStopName;
  if (rateEl) rateEl.textContent = `₹ ${Number(assign.monthlyFee).toLocaleString('en-IN')}`;
  if (statusEl) statusEl.textContent = assign.active ? 'Active' : 'Service Stopped';

  // Reset student-specific inputs when switching
  const discAmtInput = document.getElementById('tr_col_discount_amount');
  if (discAmtInput) discAmtInput.value = '0';
  const reasonInput = document.getElementById('tr_col_discount_reason');
  if (reasonInput) reasonInput.value = '';
  const discDisp = document.getElementById('tr_col_discount_display');
  if (discDisp) discDisp.textContent = '₹ 0';
  const modeSelect = document.getElementById('tr_col_payment_mode');
  if (modeSelect) modeSelect.value = 'Cash';

  const searchInput = document.getElementById('tr_col_search_input');
  if (searchInput) searchInput.value = '';
  const searchResults = document.getElementById('tr_col_search_results');
  if (searchResults) {
    searchResults.style.display = 'none';
    searchResults.innerHTML = '';
  }

  // Render month list with eligibility checks
  renderCollectMonthsList();
}

function onCollectSearchInput() {
  const query = (document.getElementById('tr_col_search_input')?.value || '').trim().toLowerCase();
  const resultsEl = document.getElementById('tr_col_search_results');
  if (!resultsEl) return;

  if (!query) {
    resultsEl.style.display = 'none';
    resultsEl.innerHTML = '';
    return;
  }

  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const activeStudents = getActiveTransportStudents();
  const matches = activeStudents.filter(s => {
    if (!assignments[s.id]) return false;
    const n = String(s.name || '').toLowerCase();
    const a = String(s.admno || '').toLowerCase();
    return n.includes(query) || a.includes(query);
  });

  if (matches.length === 0) {
    resultsEl.innerHTML = '<div style="padding:8px 12px;font-size:12px;color:#64748b">No matching transport students</div>';
    resultsEl.style.display = 'block';
    return;
  }

  resultsEl.innerHTML = matches.map(s => {
    const assign = assignments[s.id];
    const clsText = s.cls + (s.section ? ' ' + s.section : '');
    return `
      <div style="padding:7px 12px;cursor:pointer;border-bottom:1px solid #f1f5f9;font-size:12px"
           onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background='#fff'"
           onclick="selectCollectStudentFromSearch(${s.id})">
        <div style="font-weight:700;color:#0f172a">${escapeHtml(s.name)}</div>
        <div style="font-size:11px;color:#64748b">Adm: ${escapeHtml(s.admno)} • Class: ${clsText} • Stop: ${assign.pickupStopName}</div>
      </div>
    `;
  }).join('');
  resultsEl.style.display = 'block';
}

function selectCollectStudentFromSearch(studentId) {
  selectCollectStudent(studentId);
}

function onCollectClassFilterChange() {
  renderCollectStudentSwitcher(transportState.selectedStudentForCollect?.id);
}

function onCollectStudentFilterInput() {
  onCollectSearchInput();
}

function populateCollectSessionDropdown(selectedSession) {
  const selectEl = document.getElementById('tr_col_session_select');
  if (!selectEl) return;

  const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
  const currentSel = selectedSession || transportState.collectSession || activeSess;

  const [curStartYear] = parseSessionYears(activeSess);
  const sessionList = [];

  // 1. Add active session first
  sessionList.push(activeSess);

  // 2. Add sessions from DB.sessions if available
  if (Array.isArray(DB.sessions)) {
    DB.sessions.forEach(s => {
      const sName = (typeof s === 'string' ? s : s.name);
      if (sName && !sessionList.includes(sName)) {
        sessionList.push(sName);
      }
    });
  }

  // 3. Ensure candidate historical academic sessions exist (e.g. 2025–26, 2024–25)
  for (let offset = 1; offset <= 3; offset++) {
    const prevStartYr = curStartYear - offset;
    const prevEndYr = prevStartYr + 1;
    const prevCandidate = `${prevStartYr}–${String(prevEndYr).slice(2)}`;
    if (!sessionList.includes(prevCandidate)) {
      sessionList.push(prevCandidate);
    }
  }

  // Sort sessions: active session first, then descending by start year
  sessionList.sort((a, b) => {
    if (a === activeSess) return -1;
    if (b === activeSess) return 1;
    const [yA] = parseSessionYears(a);
    const [yB] = parseSessionYears(b);
    return yB - yA;
  });

  selectEl.innerHTML = sessionList.map(s => {
    const isCur = (s === activeSess);
    const label = isCur ? `${s} (Current Session)` : `${s} (Previous Session)`;
    return `<option value="${escapeHtml(s)}"${s === currentSel ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');

  // Update session badge
  const badgeEl = document.getElementById('tr_col_session_badge');
  if (badgeEl) {
    if (currentSel === activeSess) {
      badgeEl.textContent = 'Current Session';
      badgeEl.style.background = '#ede9fe';
      badgeEl.style.color = '#6d28d9';
    } else {
      badgeEl.textContent = 'Previous Session Dues';
      badgeEl.style.background = '#fef3c7';
      badgeEl.style.color = '#b45309';
    }
  }
}

function onCollectSessionChange(newSession) {
  transportState.collectSession = newSession;
  const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
  const badgeEl = document.getElementById('tr_col_session_badge');
  if (badgeEl) {
    if (newSession === activeSess) {
      badgeEl.textContent = 'Current Session';
      badgeEl.style.background = '#ede9fe';
      badgeEl.style.color = '#6d28d9';
    } else {
      badgeEl.textContent = 'Previous Session Dues';
      badgeEl.style.background = '#fef3c7';
      badgeEl.style.color = '#b45309';
    }
  }

  // Reset student-specific inputs when switching sessions
  const discAmtInput = document.getElementById('tr_col_discount_amount');
  if (discAmtInput) discAmtInput.value = '0';
  const reasonInput = document.getElementById('tr_col_discount_reason');
  if (reasonInput) reasonInput.value = '';
  const discDisp = document.getElementById('tr_col_discount_display');
  if (discDisp) discDisp.textContent = '₹ 0';

  renderCollectMonthsList();
}

function populateCollectStudentSwitcher(selectedId) {
  const clsEl = document.getElementById('tr_col_class_filter');
  if (clsEl && clsEl.options.length <= 1) {
    clsEl.innerHTML = '<option value="all">All Classes</option>';
    CLASSES.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = (c === 'NC' ? 'Nursery' : (c === 'LKG' || c === 'UKG' ? c : 'Class ' + c));
      clsEl.appendChild(opt);
    });
  }

  renderCollectStudentSwitcher(selectedId);
}

function renderCollectStudentSwitcher(selectedId) {
  const switcherEl = document.getElementById('tr_col_student_switcher');
  if (!switcherEl) return;

  const clsFilter = (document.getElementById('tr_col_class_filter')?.value || 'all').trim().toLowerCase();
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const activeStudents = getActiveTransportStudents();

  // Filter transport students by class filter only (search input has its own dropdown results)
  const transportStudents = activeStudents.filter(s => {
    if (!assignments[s.id]) return false;
    if (clsFilter !== 'all') {
      const sCls = String(s.cls || '').trim().toLowerCase();
      if (sCls !== clsFilter) return false;
    }
    return true;
  });

  switcherEl.innerHTML = '';
  if (transportStudents.length === 0) {
    switcherEl.innerHTML = '<option value="">No transport students in selected class</option>';
    return;
  }

  transportStudents.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    const clsText = s.cls + (s.section ? ' ' + s.section : '');
    opt.textContent = `${s.name} (${s.admno}) - Class ${clsText}`;
    if (s.id === Number(selectedId)) opt.selected = true;
    switcherEl.appendChild(opt);
  });
}

function onCollectStudentSwitcherChange(newStudentId) {
  if (newStudentId && Number(newStudentId) !== transportState.selectedStudentForCollect?.id) {
    selectCollectStudent(Number(newStudentId));
  }
}

function onCollectAdvanceToggle() {
  renderCollectMonthsList();
}

function onToggleSelectAllEligibleMonths() {
  const eligibleChecks = Array.from(document.querySelectorAll('.tr-due-mo-check:not(:disabled)'));
  if (eligibleChecks.length === 0) return;

  const allChecked = eligibleChecks.every(cb => cb.checked);
  eligibleChecks.forEach(cb => {
    cb.checked = !allChecked;
  });

  const btn = document.getElementById('tr_btn_select_all_months');
  if (btn) {
    btn.textContent = allChecked ? 'Select All' : 'Deselect All';
  }

  onTransportMonthToggle();
}

function renderCollectMonthsList() {
  const student = transportState.selectedStudentForCollect;
  if (!student) return;

  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[student.id];
  if (!assign) return;

  const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
  const allowAdvance = !!document.getElementById('tr_col_allow_advance')?.checked;
  const curMonthSortKey = getFeeMonthSortKey(getCurrentMonthKey());
  const [curStartYear] = parseSessionYears(activeSess);
  const sessionStartSortKey = curStartYear * 100 + 4; // e.g. 202604

  const mListEl = document.getElementById('tr_col_months_list');
  if (!mListEl) return;

  const studentMonths = getStudentAllTransportMonths(student, assign, activeSess, curMonthSortKey, allowAdvance);

  if (studentMonths.length === 0) {
    mListEl.innerHTML = `
      <div style="text-align:center;padding:24px 16px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px;color:#64748b;font-size:12px">
        <div style="font-size:22px;margin-bottom:6px">📋</div>
        <div style="font-weight:700;color:#334155;margin-bottom:4px;font-size:13px">No Transport Months Available</div>
        <div>No transport months found for <strong>${escapeHtml(student.name)}</strong>.</div>
      </div>
    `;
    const btn = document.getElementById('tr_btn_select_all_months');
    if (btn) btn.style.display = 'none';
    const totalEl = document.getElementById('tr_col_total_display');
    if (totalEl) totalEl.textContent = '₹ 0';
    const discDisp = document.getElementById('tr_col_discount_display');
    if (discDisp) discDisp.textContent = '₹ 0';
    const amtInput = document.getElementById('tr_col_amount_input');
    if (amtInput) amtInput.value = '0';
    const balEl = document.getElementById('tr_col_balance_display');
    if (balEl) balEl.textContent = '₹ 0';
    const prevBox = document.getElementById('tr_col_allocation_preview');
    if (prevBox) prevBox.innerHTML = '<span style="color:#64748b;font-style:italic">No months eligible for collection.</span>';
    return;
  }

  const rowsHtml = [];
  let eligibleCount = 0;

  studentMonths.forEach(item => {
    const m = item.monthStr;
    const mSortKey = item.sortKey;
    const isEnrolled = isMonthInAssignmentPeriod(m, assign.effectiveFrom, assign.stoppedAt, assign.active);
    const { paid, discount } = getStudentMonthTransportAccounting(student.id, m);
    const fee = isEnrolled ? (Number(assign.monthlyFee) || 0) : 0;
    const balance = Math.max(0, fee - discount - paid);
    const isPreviousSession = (mSortKey < sessionStartSortKey);

    // Rule: Do not charge months before enrollment date
    if (!isEnrolled) {
      if (paid > 0) {
        // Historical settled
        rowsHtml.push(`
          <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;font-size:12px">
            <div style="display:flex;align-items:center;gap:8px">
              <input type="checkbox" disabled checked style="accent-color:#16a34a">
              <span style="font-weight:600;color:#166534">${escapeHtml(m)} (Paid: ₹${paid.toLocaleString('en-IN')})</span>
            </div>
            <span class="tr-badge tr-badge-paid">Paid</span>
          </div>
        `);
      } else {
        rowsHtml.push(`
          <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;opacity:0.6;font-size:12px">
            <div style="display:flex;align-items:center;gap:8px">
              <input type="checkbox" disabled>
              <span style="font-weight:600;color:#64748b">${escapeHtml(m)}</span>
            </div>
            <span class="tr-badge tr-badge-na">Not Applicable</span>
          </div>
        `);
      }
      return;
    }

    if (balance === 0 && (paid > 0 || discount >= fee)) {
      // Fully Paid
      rowsHtml.push(`
        <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;font-size:12px">
          <div style="display:flex;align-items:center;gap:8px">
            <input type="checkbox" disabled checked style="accent-color:#16a34a">
            <span style="font-weight:600;color:#166534">${escapeHtml(m)} (Paid: ₹${paid.toLocaleString('en-IN')}${discount > 0 ? ' • Disc: ₹' + discount.toLocaleString('en-IN') : ''})</span>
          </div>
          <span class="tr-badge tr-badge-paid">Paid</span>
        </div>
      `);
      return;
    }

    const isUpcoming = (mSortKey > curMonthSortKey);

    if (isUpcoming && !allowAdvance) {
      // Upcoming and advance not enabled
      rowsHtml.push(`
        <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:6px;opacity:0.75;font-size:12px" title="Check 'Include Upcoming Months (Advance)' above to collect for upcoming months">
          <div style="display:flex;align-items:center;gap:8px">
            <input type="checkbox" disabled>
            <span style="font-weight:600;color:#64748b">${escapeHtml(m)}</span>
          </div>
          <span class="tr-badge tr-badge-upcoming">Upcoming</span>
        </div>
      `);
      return;
    }

    // Due / Current Month OR Upcoming with advance enabled OR Previous session pending month
    eligibleCount++;
    const isChecked = (m === transportState.activeMonth || eligibleCount === 1);
    
    let badgeHtml = '';
    if (isUpcoming) {
      badgeHtml = `<span class="tr-badge tr-badge-upcoming">Advance</span>`;
    } else if (paid > 0) {
      badgeHtml = `<span class="tr-badge tr-badge-partial">Partial</span>`;
    } else if (isPreviousSession) {
      badgeHtml = `<span class="tr-badge tr-badge-due" style="background:#fee2e2;color:#b91c1c" title="Previous session pending fee">Previous Due</span>`;
    } else {
      badgeHtml = `<span class="tr-badge tr-badge-due">Due</span>`;
    }

    rowsHtml.push(`
      <label style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#ffffff;border:1px solid #e2e8f0;border-radius:6px;cursor:pointer;font-size:12.5px;box-shadow:0 1px 2px rgba(0,0,0,0.03)">
        <div style="display:flex;align-items:center;gap:8px">
          <input type="checkbox" class="tr-due-mo-check" value="${escapeHtml(m)}" data-fee="${fee}" data-balance="${balance}" data-paid="${paid}" ${isChecked ? 'checked' : ''} onchange="onTransportMonthToggle()">
          <span style="font-weight:600;color:#0f172a">${escapeHtml(m)}</span>
          ${paid > 0 ? `<span style="color:#16a34a;font-size:11px">(Paid: ₹${paid.toLocaleString('en-IN')})</span>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          ${badgeHtml}
          <span style="font-weight:700;color:#c0392b">₹ ${Number(balance).toLocaleString('en-IN')}</span>
        </div>
      </label>
    `);
  });

  mListEl.innerHTML = rowsHtml.join('');

  const btn = document.getElementById('tr_btn_select_all_months');
  if (btn) {
    btn.style.display = eligibleCount > 0 ? 'inline-block' : 'none';
    btn.textContent = 'Select All';
  }

  onTransportMonthToggle();
}

function onTransportMonthToggle() {
  const checks = Array.from(document.querySelectorAll('.tr-due-mo-check:checked'));
  const totalDue = checks.reduce((acc, cb) => acc + (parseFloat(cb.getAttribute('data-balance')) || 0), 0);

  const totalEl = document.getElementById('tr_col_total_display');
  if (totalEl) totalEl.textContent = `₹ ${totalDue.toLocaleString('en-IN')}`;

  const discAmtInput = document.getElementById('tr_col_discount_amount');
  let discount = parseFloat(discAmtInput?.value) || 0;
  if (discount > totalDue) {
    discount = totalDue;
    if (discAmtInput) discAmtInput.value = discount;
  }

  const discDisp = document.getElementById('tr_col_discount_display');
  if (discDisp) discDisp.textContent = `₹ ${discount.toLocaleString('en-IN')}`;

  const amtInput = document.getElementById('tr_col_amount_input');
  if (amtInput) amtInput.value = Math.max(0, totalDue - discount);

  const eligibleChecks = Array.from(document.querySelectorAll('.tr-due-mo-check:not(:disabled)'));
  const btn = document.getElementById('tr_btn_select_all_months');
  if (btn && eligibleChecks.length > 0) {
    const allChecked = eligibleChecks.every(cb => cb.checked);
    btn.textContent = allChecked ? 'Deselect All' : 'Select All';
  }

  onTransportAmountInput();
}

function onTransportDiscountInput() {
  const checks = Array.from(document.querySelectorAll('.tr-due-mo-check:checked'));
  const totalDue = checks.reduce((acc, cb) => acc + (parseFloat(cb.getAttribute('data-balance')) || 0), 0);

  const discAmtInput = document.getElementById('tr_col_discount_amount');
  let discount = parseFloat(discAmtInput?.value) || 0;
  if (discount < 0) {
    discount = 0;
    if (discAmtInput) discAmtInput.value = '0';
  }
  if (discount > totalDue) {
    discount = totalDue;
    if (discAmtInput) discAmtInput.value = String(discount);
  }

  const discDisp = document.getElementById('tr_col_discount_display');
  if (discDisp) discDisp.textContent = `₹ ${discount.toLocaleString('en-IN')}`;

  const amtInput = document.getElementById('tr_col_amount_input');
  if (amtInput) amtInput.value = Math.max(0, totalDue - discount);

  onTransportAmountInput();
}

function onTransportAmountInput() {
  const checks = Array.from(document.querySelectorAll('.tr-due-mo-check:checked'));
  const totalDue = checks.reduce((acc, cb) => acc + (parseFloat(cb.getAttribute('data-balance')) || 0), 0);

  const discAmtInput = document.getElementById('tr_col_discount_amount');
  const discount = Math.min(totalDue, Math.max(0, parseFloat(discAmtInput?.value) || 0));

  const amtInput = document.getElementById('tr_col_amount_input');
  const received = Math.max(0, parseFloat(amtInput?.value) || 0);

  const balance = Math.max(0, totalDue - discount - received);
  const balEl = document.getElementById('tr_col_balance_display');
  if (balEl) {
    balEl.textContent = `₹ ${balance.toLocaleString('en-IN')}`;
  }

  // Update allocation preview
  renderTransportAllocationPreview(checks, received, discount);
}

function renderTransportAllocationPreview(checkedBoxes, received, discount) {
  const previewBox = document.getElementById('tr_col_allocation_preview');
  if (!previewBox) return;

  if (checkedBoxes.length === 0) {
    previewBox.innerHTML = '<span style="color:#64748b;font-style:italic">Select one or more fee months above to see allocation.</span>';
    return;
  }

  let unallocRecv = received;
  let unallocDisc = discount;

  const rows = checkedBoxes.map(cb => {
    const mo = cb.value;
    const moBal = parseFloat(cb.getAttribute('data-balance')) || 0;
    const moFee = parseFloat(cb.getAttribute('data-fee')) || 0;

    const discForMo = Math.min(unallocDisc, moBal);
    unallocDisc -= discForMo;

    const afterDisc = moBal - discForMo;
    const payForMo = Math.min(unallocRecv, afterDisc);
    unallocRecv -= payForMo;

    const remBal = Math.max(0, afterDisc - payForMo);

    return `
      <tr>
        <td style="font-weight:600;color:#0f172a">${mo}</td>
        <td class="text-right">₹ ${moFee.toLocaleString('en-IN')}</td>
        <td class="text-right" style="color:#d97706">${discForMo > 0 ? '₹ ' + discForMo.toLocaleString('en-IN') : '-'}</td>
        <td class="text-right" style="font-weight:700;color:#16a34a">₹ ${payForMo.toLocaleString('en-IN')}</td>
        <td class="text-right" style="font-weight:700;color:${remBal > 0 ? '#c0392b' : '#16a34a'}">₹ ${remBal.toLocaleString('en-IN')}</td>
      </tr>
    `;
  });

  previewBox.innerHTML = `
    <table class="tr-table" style="font-size:11.5px;width:100%">
      <thead>
        <tr>
          <th>Month</th>
          <th class="text-right">Fee</th>
          <th class="text-right">Discount</th>
          <th class="text-right">Paid</th>
          <th class="text-right">Remaining</th>
        </tr>
      </thead>
      <tbody>
        ${rows.join('')}
      </tbody>
    </table>
  `;
}

let isTransportPaymentProcessing = false;
let _lastTransportSubmission = null;

async function saveTransportPayment() {
  if (isTransportPaymentProcessing) return;
  const student = transportState.selectedStudentForCollect;
  if (!student) {
    showToast('No student selected for fee collection.', 'error');
    return;
  }

  const checkedBoxes = Array.from(document.querySelectorAll('.tr-due-mo-check:checked'));
  if (checkedBoxes.length === 0) {
    showToast('Please select at least one fee month to collect.', 'error');
    return;
  }

  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[student.id];
  if (!assign) {
    showToast('Student transport assignment not found.', 'error');
    return;
  }

  const allowAdvance = !!document.getElementById('tr_col_allow_advance')?.checked;
  const curMonthSortKey = getFeeMonthSortKey(getCurrentMonthKey());
  const activeSess = transportState.activeSession || getAuthoritativeActiveSession();

  // Strict check: Prevent collecting transport fees for non-enrolled months or future months without advance
  for (const cb of checkedBoxes) {
    const moName = cb.value;
    const isEnrolled = isMonthInAssignmentPeriod(moName, assign.effectiveFrom, assign.stoppedAt, assign.active);
    if (!isEnrolled) {
      showToast(`Cannot collect transport fee for ${moName} as the student was not enrolled in transport for that month.`, 'error');
      return;
    }
    const moSortKey = getFeeMonthSortKey(moName);
    if (moSortKey > curMonthSortKey && !allowAdvance) {
      showToast(`Cannot collect transport fee for upcoming month (${moName}) unless 'Include Upcoming Months (Advance)' is enabled.`, 'error');
      return;
    }
  }

  const totalDueAcrossChecked = checkedBoxes.reduce((acc, cb) => acc + (parseFloat(cb.getAttribute('data-balance')) || 0), 0);
  const discAmtInput = document.getElementById('tr_col_discount_amount');
  const discount = Math.min(totalDueAcrossChecked, Math.max(0, parseFloat(discAmtInput?.value) || 0));
  const receivedRaw = document.getElementById('tr_col_amount_input')?.value;
  const received = parseFloat(receivedRaw);
  const reason = (document.getElementById('tr_col_discount_reason')?.value || '').trim();
  const mode = document.getElementById('tr_col_payment_mode')?.value || 'Cash';

  // Strict validation: payment must be a valid positive amount > 0
  if (isNaN(received) || received <= 0) {
    showToast('Payment amount must be greater than ₹0 to record a transport payment.', 'error');
    return;
  }

  if (discount > 0 && !reason) {
    showToast('Discount Reason is mandatory when discount is applied.', 'error');
    return;
  }

  const checkedMonths = checkedBoxes.map(cb => cb.value);

  // Month-keyed allocation algorithm:
  let unallocatedReceived = received;
  let unallocatedDiscount = discount;
  const allocations = [];

  checkedBoxes.forEach(cb => {
    const moName = cb.value;
    const moBalance = parseFloat(cb.getAttribute('data-balance')) || 0;
    const moFullFee = parseFloat(cb.getAttribute('data-fee')) || student.monthlyFee;
    const moAlreadyPaid = parseFloat(cb.getAttribute('data-paid')) || 0;

    const discForMo = Math.min(unallocatedDiscount, moBalance);
    unallocatedDiscount -= discForMo;

    const balAfterDisc = moBalance - discForMo;
    const payForMo = Math.min(unallocatedReceived, balAfterDisc);
    unallocatedReceived -= payForMo;

    const remainingForMo = Math.max(0, balAfterDisc - payForMo);

    allocations.push({
      month: moName,
      monthKey: displayToMonthKey(moName),
      session: getAcademicSessionForFeeMonth(moName),
      fee: moFullFee,
      previousPaid: moAlreadyPaid,
      discountAllocated: discForMo,
      paidAllocated: payForMo,
      balanceRemaining: remainingForMo
    });
  });

  // If excess payment remains, apply it to the last month
  if (unallocatedReceived > 0 && allocations.length > 0) {
    allocations[allocations.length - 1].paidAllocated += unallocatedReceived;
    allocations[allocations.length - 1].balanceRemaining = Math.max(0, allocations[allocations.length - 1].balanceRemaining - unallocatedReceived);
  }

  const trItemSig = checkedMonths.slice().sort().join('|');
  const trFingerprint = `${student.id}::${received}::${trItemSig}`;
  const nowTrTs = Date.now();
  if (_lastTransportSubmission &&
      _lastTransportSubmission.fingerprint === trFingerprint &&
      (nowTrTs - _lastTransportSubmission.timestamp < 4000)) {
    showToast('Duplicate transport payment prevented.', 'warning');
    return;
  }

  isTransportPaymentProcessing = true;
  const trSnapshot = JSON.stringify(DB.transport || { stops: [], assignments: {}, payments: [], nextReceiptSeq: 1 });
  try {
  if (!DB.transport) DB.transport = { stops: [], assignments: {}, payments: [], nextReceiptSeq: 1 };
  if (!Array.isArray(DB.transport.payments)) DB.transport.payments = [];

  // Generate independent transport receipt number (TR-YYYY-SEQ) with collision check
  const existingTrSet = new Set(DB.transport.payments.map(p => String(p.receiptNo || '').trim()).filter(Boolean));
  let seq = DB.transport.nextReceiptSeq || 1;
  const yr = new Date().getFullYear();
  let receiptNo = `TR-${yr}-${String(seq).padStart(4, '0')}`;
  while (existingTrSet.has(receiptNo)) {
    seq++;
    receiptNo = `TR-${yr}-${String(seq).padStart(4, '0')}`;
  }
  DB.transport.nextReceiptSeq = seq + 1;

  const now = new Date();
  const dateStr = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const remaining = Math.max(0, totalDueAcrossChecked - discount - received);

  const distinctSessions = [...new Set(allocations.map(a => a.session).filter(Boolean))];
  const receiptSession = distinctSessions.length === 1 ? distinctSessions[0] : (distinctSessions.length > 0 ? distinctSessions.join(', ') : activeSess);
  
  let sessionType = 'current';
  const allCurrent = distinctSessions.every(s => s === activeSess);
  const allPrevious = distinctSessions.every(s => s !== activeSess);
  if (allCurrent) sessionType = 'current';
  else if (allPrevious) sessionType = 'previous';
  else sessionType = 'mixed';

  const paymentRecord = {
    id: 'trp_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
    receiptNo,
    date: dateStr,
    timestamp: now.toISOString(),
    session: receiptSession,
    sessionType,
    studentId: student.id,
    studentName: student.name,
    admNo: student.admNo,
    class: student.class,
    pickup: student.pickup,
    drop: student.drop,
    months: checkedMonths,
    allocations,
    totalFee: totalDueAcrossChecked,
    discount,
    discountReason: reason,
    amountReceived: received,
    remainingBalance: remaining,
    paymentMode: mode,
    reversed: false
  };

  DB.transport.payments.push(paymentRecord);
  transportState.activeReceipt = paymentRecord;

  // Invalidate performance indices so previous session dues & accounting are immediately recomputed
  invalidatePerformanceIndices();
  const trSaveOk = await saveDB(true);
  if (trSaveOk !== true) {
    throw new Error('Failed to save transport payment.');
  }
  _lastTransportSubmission = { fingerprint: trFingerprint, timestamp: Date.now() };

  closeM('modalCollectTransport');
  populateTransportReceiptModal(paymentRecord);
  openM('modalTransportReceipt');
  renderTransportLedger();
  showToast(`Transport fee payment of ${safeCurrency(received)} recorded successfully!`, 'success');
  } catch (err) {
    console.error('[Transport Fee Safety] Transaction failed, rolling back:', err);
    DB.transport = JSON.parse(trSnapshot);
    invalidatePerformanceIndices();
    showToast('Transport payment failed: ' + (err.message || 'Rolled back safely.'), 'error');
  } finally {
    isTransportPaymentProcessing = false;
  }
}

// ============================================================
// MODAL 4: TRANSPORT FEE RECEIPT PREVIEW
// ============================================================

// Helper: Format consecutive transport months into compact date range (e.g. "April 2026 - October 2026")
function formatCompactTransportMonthRange(months) {
  if (!months) return '-';
  if (typeof months === 'string') {
    months = months.split(',').map(m => m.trim()).filter(Boolean);
  }
  if (!Array.isArray(months) || months.length === 0) return '-';

  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  const parsed = [];
  const seen = new Set();

  for (const mStr of months) {
    if (!mStr || typeof mStr !== 'string') continue;
    const trimmed = mStr.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) {
      parsed.push({ raw: trimmed, val: -1 });
      continue;
    }
    const mName = parts[0];
    const yr = parseInt(parts[1], 10);
    const mIdx = monthNames.findIndex(m => m.toLowerCase() === mName.toLowerCase());
    if (mIdx === -1 || isNaN(yr)) {
      parsed.push({ raw: trimmed, val: -1 });
      continue;
    }
    const val = yr * 12 + mIdx;
    if (!seen.has(val)) {
      seen.add(val);
      parsed.push({
        raw: trimmed,
        name: monthNames[mIdx],
        year: yr,
        val: val
      });
    }
  }

  if (parsed.length === 0) return '-';
  if (parsed.some(p => p.val === -1)) {
    return months.join(', ');
  }

  // Sort chronologically regardless of selection order
  parsed.sort((a, b) => a.val - b.val);

  const runs = [];
  let currentRun = [];

  parsed.forEach(item => {
    if (currentRun.length === 0) {
      currentRun.push(item);
    } else {
      const prev = currentRun[currentRun.length - 1];
      if (item.val === prev.val + 1) {
        currentRun.push(item);
      } else {
        runs.push(currentRun);
        currentRun = [item];
      }
    }
  });
  if (currentRun.length > 0) {
    runs.push(currentRun);
  }

  return runs.map(run => {
    if (run.length === 1) {
      return `${run[0].name} ${run[0].year}`;
    } else {
      return `${run[0].name} ${run[0].year} - ${run[run.length - 1].name} ${run[run.length - 1].year}`;
    }
  }).join(', ');
}

// Return short 3-letter range representation (e.g. "Apr 2025 – Nov 2026")
function formatCompactTransportMonthRangeShort(months) {
  if (!months) return '-';
  if (typeof months === 'string') {
    months = months.split(',').map(m => m.trim()).filter(Boolean);
  }
  if (!Array.isArray(months) || months.length === 0) return '-';

  const shortNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fullNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  const parsed = [];
  const seen = new Set();

  for (const mStr of months) {
    if (!mStr || typeof mStr !== 'string') continue;
    const trimmed = mStr.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) {
      parsed.push({ raw: trimmed, val: -1 });
      continue;
    }
    const mName = parts[0];
    const yr = parseInt(parts[1], 10);
    const mIdx = fullNames.findIndex(m => m.toLowerCase() === mName.toLowerCase());
    if (mIdx === -1 || isNaN(yr)) {
      parsed.push({ raw: trimmed, val: -1 });
      continue;
    }
    const val = yr * 12 + mIdx;
    if (!seen.has(val)) {
      seen.add(val);
      parsed.push({
        raw: trimmed,
        shortName: shortNames[mIdx],
        year: yr,
        val: val
      });
    }
  }

  if (parsed.length === 0) return '-';
  if (parsed.some(p => p.val === -1)) {
    return months.join(', ');
  }

  parsed.sort((a, b) => a.val - b.val);

  const runs = [];
  let currentRun = [];

  parsed.forEach(item => {
    if (currentRun.length === 0) {
      currentRun.push(item);
    } else {
      const prev = currentRun[currentRun.length - 1];
      if (item.val === prev.val + 1) {
        currentRun.push(item);
      } else {
        runs.push(currentRun);
        currentRun = [item];
      }
    }
  });
  if (currentRun.length > 0) {
    runs.push(currentRun);
  }

  return runs.map(run => {
    if (run.length === 1) {
      return `${run[0].shortName} ${run[0].year}`;
    } else {
      return `${run[0].shortName} ${run[0].year} – ${run[run.length - 1].shortName} ${run[run.length - 1].year}`;
    }
  }).join(', ');
}

// Determine academic session for any given month (e.g. "April 2025" -> "2025–26", "March 2026" -> "2025–26")
function getAcademicSessionForFeeMonth(monthStrOrKey) {
  const sortKey = getFeeMonthSortKey(monthStrOrKey);
  if (!sortKey) return (typeof transportState !== 'undefined' && transportState.activeSession) || (DB && DB.settings && DB.settings.currentSession) || '2026–27';
  const yr = Math.floor(sortKey / 100);
  const mo = sortKey % 100;
  const startYr = (mo >= 4) ? yr : yr - 1;
  const endYr = startYr + 1;
  return `${startYr}–${String(endYr).slice(2)}`;
}

// Generate chronological sequence of transport months across historical and current sessions for a student
function getStudentAllTransportMonths(student, assign, activeSession, curMonthSortKey, allowAdvance) {
  if (!student || !assign) return [];
  const [curStartYear, curEndYear] = parseSessionYears(activeSession || (DB.settings && DB.settings.currentSession) || '2026–27');

  let startSortKey = getFeeMonthSortKey(assign.effectiveFrom);
  if (!startSortKey) {
    ensurePerformanceIndices();
    const payments = _idxTransportPaymentsByStudent.get(student.id) || [];
    let minPayKey = 999999;
    payments.forEach(p => {
      if (!p.reversed && isValidTransportPayment(p)) {
        if (Array.isArray(p.allocations)) {
          p.allocations.forEach(al => {
            const k = getFeeMonthSortKey(al.month);
            if (k && k < minPayKey) minPayKey = k;
          });
        }
      }
    });
    if (minPayKey < 999999) {
      startSortKey = minPayKey;
    } else {
      startSortKey = curStartYear * 100 + 4;
    }
  }

  let endSortKey = curEndYear * 100 + 3;
  if (assign.stoppedAt) {
    const stopKey = getFeeMonthSortKey(assign.stoppedAt);
    if (stopKey && stopKey < endSortKey) {
      endSortKey = stopKey;
    }
  }

  const allMonths = [];
  let curKey = startSortKey;
  while (curKey <= endSortKey) {
    const yr = Math.floor(curKey / 100);
    const mo = curKey % 100;
    const moStr = `${SYS_MONTHS[mo - 1]} ${yr}`;
    allMonths.push({
      monthStr: moStr,
      sortKey: curKey,
      year: yr,
      monthNum: mo
    });

    if (mo === 12) {
      curKey = (yr + 1) * 100 + 1;
    } else {
      curKey = yr * 100 + (mo + 1);
    }
  }

  return allMonths;
}

// Calculate total outstanding transport fee across all sessions (previous + current) for a student
function getStudentTotalOutstandingTransportDues(studentId, activeSession, activeMonth) {
  if (!studentId) return { totalOutstanding: 0, pendingMonths: [] };
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[studentId];
  if (!assign) return { totalOutstanding: 0, pendingMonths: [] };

  const [curStartYear] = parseSessionYears(activeSession || (DB.settings && DB.settings.currentSession) || '2026–27');
  
  let startSortKey = getFeeMonthSortKey(assign.effectiveFrom);
  if (!startSortKey) {
    startSortKey = (curStartYear - 1) * 100 + 4;
  }

  const curMoKey = activeMonth || (typeof transportState !== 'undefined' && transportState.activeMonth) || getCurrentMonthKey();
  const endSortKey = Math.min(
    getFeeMonthSortKey(curMoKey) || (curStartYear * 100 + 12),
    assign.stoppedAt ? getFeeMonthSortKey(assign.stoppedAt) : 999999
  );

  let totalOutstanding = 0;
  const pendingMonths = [];

  let curKey = startSortKey;
  while (curKey <= endSortKey) {
    const yr = Math.floor(curKey / 100);
    const mo = curKey % 100;
    const moStr = `${SYS_MONTHS[mo - 1]} ${yr}`;
    
    const isEnrolled = isMonthInAssignmentPeriod(moStr, assign.effectiveFrom, assign.stoppedAt, assign.active);
    if (isEnrolled) {
      const fee = safeNum(assign.monthlyFee, 0);
      const { paid, discount } = getStudentMonthTransportAccounting(studentId, moStr);
      const bal = Math.max(0, fee - discount - paid);
      if (bal > 0) {
        totalOutstanding += bal;
        pendingMonths.push(moStr);
      }
    }

    if (mo === 12) {
      curKey = (yr + 1) * 100 + 1;
    } else {
      curKey = yr * 100 + (mo + 1);
    }
  }

  return { totalOutstanding, pendingMonths };
}

function populateTransportReceiptModal(rcpt) {
  if (!rcpt) return;
  const schoolName = (DB && DB.settings && DB.settings.schoolName) || 'School Management System';
  const scNameEl = document.getElementById('tr_rcpt_school_name');
  if (scNameEl) scNameEl.textContent = schoolName;

  const logoImg = document.getElementById('tr_rcpt_logo_img');
  const logoUri = getSchoolLogoDataUri();
  if (logoImg) {
    logoImg.src = logoUri;
    if (logoImg.style) {
      logoImg.style.display = logoUri ? 'inline-block' : 'none';
    }
  }

  const noEl = document.getElementById('tr_rcpt_no');
  const dtEl = document.getElementById('tr_rcpt_date');
  const sessEl = document.getElementById('tr_rcpt_session');
  const stNameEl = document.getElementById('tr_rcpt_st_name');
  const stAdmEl = document.getElementById('tr_rcpt_st_adm');
  const stClsEl = document.getElementById('tr_rcpt_st_class');
  const pickEl = document.getElementById('tr_rcpt_pickup');
  const dropEl = document.getElementById('tr_rcpt_drop');

  const rcptSession = rcpt.session || transportState.activeSession || '2026–27';
  if (noEl) noEl.textContent = rcpt.receiptNo || '–';
  if (dtEl) dtEl.textContent = rcpt.date || '–';
  if (sessEl) sessEl.textContent = rcptSession;
  if (stNameEl) stNameEl.textContent = rcpt.studentName || '–';
  if (stAdmEl) stAdmEl.textContent = rcpt.admNo || '–';
  if (stClsEl) stClsEl.textContent = rcpt.class || '–';
  if (pickEl) pickEl.textContent = rcpt.pickup || '-';
  if (dropEl) dropEl.textContent = rcpt.drop || '-';

  const months = rcpt.months || (Array.isArray(rcpt.allocations) ? rcpt.allocations.map(a => a.month) : (rcpt.month ? [rcpt.month + (rcpt.year ? ' ' + rcpt.year : '')] : []));
  const moText = formatCompactTransportMonthRange(months);

  const totalFee = safeNum(rcpt.totalFee, safeNum(rcpt.amount, 0));
  const discount = safeNum(rcpt.discount, 0);
  const received = safeNum(rcpt.amountReceived !== undefined ? rcpt.amountReceived : rcpt.amount, 0);
  const balance = safeNum(rcpt.remainingBalance, Math.max(0, totalFee - discount - received));

  const discLabel = (discount > 0 && rcpt.discountReason)
    ? `Discount <span style="font-size:10.5px;color:#64748b;font-weight:normal">(${escapeHtml(rcpt.discountReason)})</span>`
    : 'Discount';

  let sessLabel = escapeHtml(rcptSession);
  if (rcpt.sessionType === 'mixed') {
    sessLabel = `${escapeHtml(rcptSession)} <span style="font-size:10px;color:#2563eb;font-weight:700">(Mixed Sessions)</span>`;
  } else if (rcpt.sessionType === 'previous' || (rcpt.session && rcpt.session !== (transportState.activeSession || '2026–27'))) {
    sessLabel = `${escapeHtml(rcptSession)} <span style="font-size:10px;color:#d97706;font-weight:700">(Previous Session)</span>`;
  }

  const tbody = document.getElementById('tr_rcpt_items_tbody');
  if (tbody) {
    tbody.innerHTML = `
      <tr><td>Academic Session</td><td class="text-right" style="font-weight:600">${sessLabel}</td></tr>
      <tr><td>Fee Month</td><td class="text-right" id="tr_rcpt_month">${escapeHtml(moText)}</td></tr>
      <tr><td>Transport Fee</td><td class="text-right" id="tr_rcpt_fee">${totalFee.toFixed(2)}</td></tr>
      <tr><td>${discLabel}</td><td class="text-right" id="tr_rcpt_disc">${discount.toFixed(2)}</td></tr>
      <tr style="font-weight:700"><td>Amount Received</td><td class="text-right" id="tr_rcpt_received">${received.toFixed(2)}</td></tr>
      <tr style="font-weight:700;color:${balance > 0 ? '#c0392b' : '#0f172a'}"><td>Remaining Balance</td><td class="text-right" id="tr_rcpt_bal">${balance.toFixed(2)}</td></tr>
    `;
  }

  const modeEl = document.getElementById('tr_rcpt_mode');
  if (modeEl) modeEl.textContent = rcpt.paymentMode || 'Cash';
}

function printTransportReceipt() {
  const printArea = document.getElementById('tr_receipt_print_area');
  if (!printArea) return;

  const logoUri = getSchoolLogoDataUri();
  const printClone = printArea.cloneNode(true);
  const cloneLogo = printClone.querySelector('#tr_rcpt_logo_img') || printClone.querySelector('img');
  if (cloneLogo) {
    cloneLogo.src = logoUri;
    cloneLogo.style.display = logoUri ? 'inline-block' : 'none';
  }

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Transport Fee Receipt</title>
<style>
  body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; margin: 20px; color: #0f172a; background: #fff; }
  .tr-receipt-container { width: 100%; max-width: 480px; margin: 0 auto; border: 1px solid #cbd5e1; border-radius: 6px; padding: 18px; background: #fff; box-sizing: border-box; }
  .tr-rcpt-header { text-align: center; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px; margin-bottom: 10px; }
  .tr-rcpt-school { font-size: 15px; font-weight: 800; color: #2E236C; letter-spacing: 0.3px; }
  .tr-rcpt-subtitle { font-size: 11px; font-weight: 700; color: #475569; margin-top: 2px; letter-spacing: 0.5px; }
  .tr-rcpt-meta-row { display: flex; justify-content: space-between; font-size: 11.5px; font-weight: 600; color: #64748b; margin-bottom: 10px; border-bottom: 1px dashed #cbd5e1; padding-bottom: 6px; }
  .tr-rcpt-student-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 12px; font-size: 11.5px; margin-bottom: 10px; display: flex; flex-direction: column; gap: 4px; }
  .tr-rcpt-table { width: 100%; border-collapse: collapse; font-size: 11.5px; margin-bottom: 10px; }
  .tr-rcpt-table th { background: #f1f5f9; padding: 6px 8px; border: 1px solid #cbd5e1; text-align: left; font-weight: 700; }
  .tr-rcpt-table td { padding: 6px 8px; border: 1px solid #cbd5e1; text-align: left; }
  .tr-rcpt-table td.text-right, .tr-rcpt-table th.text-right { text-align: right; }
  .tr-rcpt-sig-area { margin-top: 20px; display: flex; justify-content: flex-end; text-align: center; }
  .tr-rcpt-sig-line { border-top: 1px solid #0f172a; width: 140px; padding-top: 4px; font-size: 10.5px; font-weight: 600; }
</style>
</head>
<body>
  ${printClone.outerHTML}
</body>
</html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    window.print();
  }
}

// ============================================================
// MODAL 5: STUDENT TRANSPORT DETAILS & ACTIONS
// ============================================================

let isViewAllTransportReceipts = false;

function formatEffectiveFromMonth(val) {
  if (!val) return 'Start';
  if (/^\d{4}-\d{2}$/.test(val)) {
    const [y, m] = val.split('-');
    const mIdx = parseInt(m, 10) - 1;
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    return months[mIdx] || val;
  }
  const parts = String(val).trim().split(/\s+/);
  return parts[0] || val;
}

function openStudentTransportDetailsModal(studentId) {
  const student = (DB.students || []).find(s => s.id === Number(studentId));
  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const assign = assignments[studentId];

  if (!student || !assign) {
    showToast('Student transport record not found.', 'error');
    return;
  }

  transportState.selectedStudentForDetails = studentId;

  // Header Title
  const titleEl = document.getElementById('tr_details_modal_title');
  if (titleEl) {
    titleEl.textContent = `${student.name} (${student.admno}) — Transport Details`;
  }

  // Session Badge
  const sessLabel = document.getElementById('tr_details_session_label');
  if (sessLabel) {
    sessLabel.textContent = `Session: ${transportState.activeSession || '2026–27'}`;
  }

  // Top Student Info Card: Photo & Metadata
  const photoImg = document.getElementById('tr_det_photo_img');
  const photoPh = document.getElementById('tr_det_photo_ph');
  if (photoImg) { photoImg.src = ''; photoImg.style.display = 'none'; }
  if (photoPh) { photoPh.style.display = 'flex'; }

  const cleanPhoto = (student.photo && typeof student.photo === 'string' && student.photo.trim() !== '' && student.photo.trim() !== 'null' && student.photo.trim() !== 'undefined') ? student.photo.trim() : '';
  if (cleanPhoto) {
    resolveStudentPhotoUrl(cleanPhoto).then(uri => {
      if (uri && photoImg) {
        photoImg.src = uri;
        photoImg.style.display = 'block';
        if (photoPh) photoPh.style.display = 'none';
      }
    }).catch(() => {});
  }

  const nameAdmEl = document.getElementById('tr_det_name_adm');
  if (nameAdmEl) nameAdmEl.textContent = `${student.name} (${student.admno})`;

  const statusPill = document.getElementById('tr_det_status_pill');
  if (statusPill) {
    if (assign.active) {
      statusPill.className = 'tr-det-pill-active';
      statusPill.textContent = 'Active';
    } else {
      statusPill.className = 'tr-det-pill-stopped';
      statusPill.textContent = 'Service Stopped';
    }
  }

  const classEl = document.getElementById('tr_det_class');
  if (classEl) {
    classEl.textContent = `${student.cls || '—'}${student.section ? ' ' + student.section : ''}`;
  }

  const modeEl = document.getElementById('tr_det_mode');
  if (modeEl) {
    modeEl.textContent = assign.type === 'separate' ? 'Both Ways' : 'Single Stop';
  }

  const fEl = document.getElementById('tr_det_father');
  if (fEl) fEl.textContent = student.father || '—';

  const mEl = document.getElementById('tr_det_mother');
  if (mEl) mEl.textContent = student.mother || '—';

  const stopsLine = document.getElementById('tr_det_stops_line');
  if (stopsLine) {
    const pinSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#64748b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>`;
    if (assign.type === 'separate' && assign.dropStopName) {
      stopsLine.innerHTML = `${pinSvg} <span>Pickup Stop: <strong id="tr_det_pickup_stop">${escapeHtml(assign.pickupStopName || '—')}</strong></span><span class="tr-det-meta-sep">|</span>${pinSvg} <span>Drop Stop: <strong id="tr_det_drop_stop">${escapeHtml(assign.dropStopName || '—')}</strong></span>`;
    } else {
      stopsLine.innerHTML = `${pinSvg} <span>Pickup Stop: <strong id="tr_det_pickup_stop">${escapeHtml(assign.pickupStopName || '—')}</strong></span>`;
    }
  }

  // Monthly Transport Fee Card
  const feeEl = document.getElementById('tr_det_monthly_fee');
  if (feeEl) feeEl.textContent = `₹ ${Number(assign.monthlyFee || 0).toLocaleString('en-IN')}`;

  const effEl = document.getElementById('tr_det_effective_from');
  if (effEl) {
    const calSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#64748b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>`;
    const effMonth = formatEffectiveFromMonth(assign.effectiveFrom);
    const stoppedStr = assign.stoppedAt ? ` • Stopped: ${formatEffectiveFromMonth(assign.stoppedAt)}` : '';
    effEl.innerHTML = `${calSvg} <span>Effective From: ${escapeHtml(effMonth)}${escapeHtml(stoppedStr)}</span>`;
  }

  // Quick Action Buttons
  const btnRemove = document.getElementById('tr_btn_details_remove');
  if (btnRemove) {
    btnRemove.style.display = assign.active ? 'inline-flex' : 'none';
  }

  // 1. Month-wise Transport Usage & Fee History Section
  const sessionMonths = getTransportAcademicMonths(transportState.activeSession);
  let totalFees = 0;
  let totalPaid = 0;
  let totalDiscount = 0;
  const curMonthSortKey = getFeeMonthSortKey(getCurrentMonthKey());

  const usageTbody = document.getElementById('tr_details_usage_tbody');
  if (usageTbody) {
    usageTbody.innerHTML = sessionMonths.map(m => {
      const isEnrolled = isMonthInAssignmentPeriod(m, assign.effectiveFrom, assign.stoppedAt, assign.active);
      const mSortKey = getFeeMonthSortKey(m);
      const isFuture = mSortKey > curMonthSortKey;
      const fee = isEnrolled ? (Number(assign.monthlyFee) || 0) : 0;
      const { paid, discount } = getStudentMonthTransportAccounting(studentId, m);
      
      // Calculate dues: only eligible months up to current month can generate payable dues
      const dueAmount = (isEnrolled && !isFuture) ? Math.max(0, fee - discount - paid) : 0;

      if (isEnrolled && !isFuture) {
        // Enrolled past or current month
        totalFees += fee;
        totalPaid += paid;
        totalDiscount += discount;
      } else if (isFuture) {
        // Future month: do NOT include in Outstanding Due or billed totalFees,
        // but if advance payment was already recorded, preserve it in totals cleanly
        if (paid > 0 || discount > 0) {
          totalFees += Math.min(fee, paid + discount);
          totalPaid += paid;
          totalDiscount += discount;
        }
      } else {
        // Non-enrolled past month: fees are 0. Preserve any historical payment if it exists
        if (paid > 0) totalPaid += paid;
        if (discount > 0) totalDiscount += discount;
      }

      let enrollmentStatus = 'Enrolled';
      let statusBadgeClass = 'tr-badge-paid';
      if (!isEnrolled) {
        const fromKey = getFeeMonthSortKey(assign.effectiveFrom);
        const toKey = assign.stoppedAt ? getFeeMonthSortKey(assign.stoppedAt) : 0;
        if (toKey && mSortKey > toKey) {
          enrollmentStatus = 'Cancelled';
          statusBadgeClass = 'tr-badge-due';
        } else if (fromKey && mSortKey < fromKey) {
          enrollmentStatus = 'Not Enrolled';
          statusBadgeClass = 'tr-badge-na';
        } else {
          enrollmentStatus = 'Not Enrolled';
          statusBadgeClass = 'tr-badge-na';
        }
      } else if (isFuture) {
        // Scheduled future months show Upcoming
        enrollmentStatus = 'Upcoming';
        statusBadgeClass = 'tr-badge-upcoming';
      } else {
        // Eligible past or current enrolled month
        enrollmentStatus = 'Enrolled';
        statusBadgeClass = 'tr-badge-paid';
      }

      const typeStr = isEnrolled ? (assign.type === 'separate' ? 'Both Ways' : 'Single Stop') : '—';
      const pickupStr = isEnrolled ? (assign.pickupStopName || '—') : '—';
      const displayMonth = m.replace(/(\w{3})\w*\s+(\d{4})/, '$1 $2');

      const feeStr = isEnrolled ? `₹ ${fee.toLocaleString('en-IN')}` : '—';
      const paidStr = paid > 0 ? `₹ ${paid.toLocaleString('en-IN')}` : (isEnrolled ? '₹ 0' : '—');
      
      let dueStr = '—';
      if (isEnrolled && !isFuture) {
        if (dueAmount === 0) {
          dueStr = `<span style="color:#16a34a;font-weight:700">₹ 0</span>`;
        } else {
          dueStr = `<span style="color:#c0392b;font-weight:700">₹ ${dueAmount.toLocaleString('en-IN')}</span>`;
        }
      } else {
        dueStr = '—';
      }

      return `
        <tr>
          <td style="font-weight:700;color:#0f172a">${escapeHtml(displayMonth)}</td>
          <td class="text-center"><span class="tr-badge ${statusBadgeClass}">${escapeHtml(enrollmentStatus)}</span></td>
          <td style="color:#475569">${escapeHtml(typeStr)}</td>
          <td style="color:#1e293b">${escapeHtml(pickupStr)}</td>
          <td class="text-right" style="font-weight:600;color:#0f172a">${feeStr}</td>
          <td class="text-right" style="font-weight:600;color:#0f172a">${paidStr}</td>
          <td class="text-right">${dueStr}</td>
        </tr>
      `;
    }).join('');
  }

  // Payment Summary Card calculation
  const outstandingDue = Math.max(0, totalFees - totalPaid - totalDiscount);

  const totFeesEl = document.getElementById('tr_sum_total_fees');
  if (totFeesEl) totFeesEl.textContent = `₹ ${totalFees.toLocaleString('en-IN')}`;

  const totPaidEl = document.getElementById('tr_sum_total_paid');
  if (totPaidEl) totPaidEl.textContent = `₹ ${totalPaid.toLocaleString('en-IN')}`;

  const totDiscEl = document.getElementById('tr_sum_total_disc');
  if (totDiscEl) totDiscEl.textContent = `₹ ${totalDiscount.toLocaleString('en-IN')}`;

  const dueBox = document.getElementById('tr_sum_due_box');
  const dueValEl = document.getElementById('tr_sum_outstanding_due');
  if (dueBox && dueValEl) {
    dueValEl.textContent = `₹ ${outstandingDue.toLocaleString('en-IN')}`;
    if (outstandingDue === 0) {
      dueBox.className = 'tr-sum-due-box zero';
    } else {
      dueBox.className = 'tr-sum-due-box due';
    }
  }

  // 2. Payment Receipts Section
  const tbody = document.getElementById('tr_details_history_tbody');
  const countEl = document.getElementById('tr_details_payments_count');
  const viewAllBtn = document.getElementById('tr_btn_view_all_rcpts');
  const wrapEl = document.getElementById('tr_details_receipts_wrap');

  isViewAllTransportReceipts = false;
  if (wrapEl) wrapEl.style.maxHeight = '180px';

  const allPayments = (DB.transport && Array.isArray(DB.transport.payments)) ? DB.transport.payments : [];
  const payments = allPayments.filter(p => p.studentId === studentId && isValidTransportPayment(p));

  if (countEl) countEl.textContent = String(payments.length);

  if (tbody) {
    if (payments.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:24px 16px;color:#64748b;font-size:12px;font-weight:500">No transport payments recorded yet.</td></tr>`;
      if (viewAllBtn) viewAllBtn.style.display = 'none';
    } else {
      tbody.innerHTML = payments.slice().reverse().map(p => {
        const amt = safeNum(p.amountReceived !== undefined ? p.amountReceived : p.amount, 0);
        return `
          <tr>
            <td style="font-weight:700;color:#0f172a">${escapeHtml(p.receiptNo || '—')}</td>
            <td style="color:#475569">${escapeHtml(p.date || '—')}</td>
            <td class="text-right" style="font-weight:700;color:#0f172a">₹ ${amt.toLocaleString('en-IN')}</td>
            <td style="color:#475569">${escapeHtml(p.paymentMode || 'Cash')}</td>
            <td class="text-center" style="white-space:nowrap;">
              <button class="tr-rcpt-action-btn view" onclick="viewTransportReceiptByNo('${escapeHtml(p.receiptNo)}')">
                <span>👁</span> <span>View</span>
              </button>
              <button class="tr-rcpt-action-btn print" onclick="printTransportReceiptByNo('${escapeHtml(p.receiptNo)}')">
                <span>🖨</span> <span>Print</span>
              </button>
            </td>
          </tr>
        `;
      }).join('');

      if (viewAllBtn) {
        if (payments.length > 3) {
          viewAllBtn.style.display = 'inline-flex';
          viewAllBtn.setAttribute('data-count', String(payments.length));
          viewAllBtn.innerHTML = `<span>View All (${payments.length}) ➔</span>`;
        } else {
          viewAllBtn.style.display = 'none';
        }
      }
    }
  }

  openM('modalStudentTransportDetails');
}

function toggleViewAllTransportReceipts() {
  isViewAllTransportReceipts = !isViewAllTransportReceipts;
  const wrap = document.getElementById('tr_details_receipts_wrap');
  const btn = document.getElementById('tr_btn_view_all_rcpts');
  if (wrap) {
    wrap.style.maxHeight = isViewAllTransportReceipts ? 'none' : '180px';
  }
  if (btn) {
    const count = btn.getAttribute('data-count') || '';
    btn.innerHTML = isViewAllTransportReceipts ? '<span>Show Less ▴</span>' : `<span>View All (${count}) ➔</span>`;
  }
}

function printTransportReceiptByNo(receiptNo) {
  const payments = (DB.transport && Array.isArray(DB.transport.payments)) ? DB.transport.payments : [];
  const rcpt = payments.find(p => p.receiptNo === receiptNo && isValidTransportPayment(p));
  if (!rcpt) return;

  populateTransportReceiptModal(rcpt);
  printTransportReceipt();
}

function onDetailsCollectClick() {
  const sid = transportState.selectedStudentForDetails;
  closeM('modalStudentTransportDetails');
  if (sid) openCollectTransportModal(sid);
}

function onDetailsEditClick() {
  const sid = transportState.selectedStudentForDetails;
  closeM('modalStudentTransportDetails');
  if (sid) openAssignTransportModal(sid);
}

function onDetailsRemoveClick() {
  const sid = transportState.selectedStudentForDetails;
  if (!sid) return;
  const student = (DB.students || []).find(s => s.id === Number(sid));
  const stName = student ? student.name : 'this student';

  if (!confirm(`Are you sure you want to stop transport service for ${stName}?\n\nPast billing history and payments will remain safely preserved.`)) {
    return;
  }
  removeStudentTransport(sid, transportState.activeMonth);
}

function viewTransportReceiptByNo(receiptNo) {
  const payments = (DB.transport && Array.isArray(DB.transport.payments)) ? DB.transport.payments : [];
  const rcpt = payments.find(p => p.receiptNo === receiptNo && isValidTransportPayment(p));
  if (!rcpt) return;

  closeM('modalStudentTransportDetails');
  populateTransportReceiptModal(rcpt);
  openM('modalTransportReceipt');
}

// Ensure showToast helper exists safely
if (typeof showToast !== 'function') {
  function showToast(msg, type = 'success') {
    if (typeof toast === 'function') toast(msg, type);
    else console.info(`[${type}] ${msg}`);
  }
}

// ============================================================
// MODAL 6: TRANSPORT PENDING DUES DETAILS
// ============================================================

var transportPendingState = {
  session: '',
  periodType: 'month', // 'month' | 'session' | 'custom'
  month: '',
  fromMonth: '',
  toMonth: '',
  class: 'all',
  stop: 'all',
  status: 'all', // 'all' | 'due' | 'partial'
  search: ''
};
var cachedTransportPendingRows = [];

function openTransportPendingDuesModal() {
  const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
  if (!transportPendingState.session) {
    transportPendingState.session = activeSess;
  }
  const sessionMonths = getTransportAcademicMonths(transportPendingState.session);
  if (!transportPendingState.month || !sessionMonths.includes(transportPendingState.month)) {
    transportPendingState.month = (transportState.activeMonth && sessionMonths.includes(transportState.activeMonth))
      ? transportState.activeMonth
      : sessionMonths[0];
  }
  if (!transportPendingState.fromMonth || !sessionMonths.includes(transportPendingState.fromMonth)) {
    transportPendingState.fromMonth = sessionMonths[0];
  }
  if (!transportPendingState.toMonth || !sessionMonths.includes(transportPendingState.toMonth)) {
    transportPendingState.toMonth = transportPendingState.month || sessionMonths[sessionMonths.length - 1];
  }

  // Inherit class and stop filters from main transport state if default
  if (transportPendingState.class === 'all' && transportState.activeClass !== 'all') {
    transportPendingState.class = transportState.activeClass;
  }
  if (transportPendingState.stop === 'all' && transportState.activeStop !== 'all') {
    transportPendingState.stop = transportState.activeStop;
  }

  populateTransportPendingDropdowns();
  renderTransportPendingDues();
  openM('modalTransportPendingDues');
}

function populateTransportPendingDropdowns() {
  // 1. Session Dropdown
  const sessEl = document.getElementById('tr_pending_f_session');
  if (sessEl) {
    const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
    const sessionList = [activeSess];
    if (Array.isArray(DB.sessions)) {
      DB.sessions.forEach(s => {
        const sName = (typeof s === 'string' ? s : s.name);
        if (sName && !sessionList.includes(sName)) sessionList.push(sName);
      });
    }
    const [curStartY] = parseSessionYears(activeSess);
    for (let offset = 1; offset <= 3; offset++) {
      const prevS = `${curStartY - offset}–${String(curStartY - offset + 1).slice(2)}`;
      if (!sessionList.includes(prevS)) sessionList.push(prevS);
    }
    sessionList.sort((a, b) => {
      if (a === activeSess) return -1;
      if (b === activeSess) return 1;
      const [yA] = parseSessionYears(a);
      const [yB] = parseSessionYears(b);
      return yB - yA;
    });
    sessEl.innerHTML = sessionList.map(s => `<option value="${s}" ${s === transportPendingState.session ? 'selected' : ''}>Session ${s}</option>`).join('');
  }

  // 2. Period Type
  const ptEl = document.getElementById('tr_pending_f_period_type');
  if (ptEl) ptEl.value = transportPendingState.periodType;

  // 3. Month Dropdowns
  const sessionMonths = getTransportAcademicMonths(transportPendingState.session);
  const moEl = document.getElementById('tr_pending_f_month');
  if (moEl) {
    moEl.innerHTML = sessionMonths.map(m => `<option value="${m}" ${m === transportPendingState.month ? 'selected' : ''}>${m}</option>`).join('');
  }
  const fromMoEl = document.getElementById('tr_pending_f_from_month');
  if (fromMoEl) {
    fromMoEl.innerHTML = sessionMonths.map(m => `<option value="${m}" ${m === transportPendingState.fromMonth ? 'selected' : ''}>${m}</option>`).join('');
  }
  const toMoEl = document.getElementById('tr_pending_f_to_month');
  if (toMoEl) {
    toMoEl.innerHTML = sessionMonths.map(m => `<option value="${m}" ${m === transportPendingState.toMonth ? 'selected' : ''}>${m}</option>`).join('');
  }

  // 4. Class Dropdown
  const clsEl = document.getElementById('tr_pending_f_class');
  if (clsEl) {
    let opts = '<option value="all">All Classes</option>';
    CLASSES.forEach(c => {
      const lbl = (c === 'NC' ? 'Nursery' : (c === 'LKG' || c === 'UKG' ? c : 'Class ' + c));
      opts += `<option value="${c}" ${c === transportPendingState.class ? 'selected' : ''}>${lbl}</option>`;
    });
    clsEl.innerHTML = opts;
  }

  // 5. Stop Dropdown
  const stopEl = document.getElementById('tr_pending_f_stop');
  if (stopEl) {
    let opts = '<option value="all">All Stops</option>';
    const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
    stops.forEach(s => {
      opts += `<option value="${escapeHtml(s.name)}" ${s.name === transportPendingState.stop ? 'selected' : ''}>${escapeHtml(s.name)}${s.active === false ? ' (Inactive)' : ''}</option>`;
    });
    stopEl.innerHTML = opts;
  }

  // 6. Status Dropdown
  const stEl = document.getElementById('tr_pending_f_status');
  if (stEl) stEl.value = transportPendingState.status;

  // 7. Search Input
  const srchEl = document.getElementById('tr_pending_f_search');
  if (srchEl) srchEl.value = transportPendingState.search;

  updateTransportPendingPeriodVisibility();
}

function updateTransportPendingPeriodVisibility() {
  const pt = transportPendingState.periodType;
  const moWrap = document.getElementById('tr_pending_month_wrap');
  const customWrap = document.getElementById('tr_pending_custom_range_wrap');
  if (moWrap) moWrap.style.display = (pt === 'month') ? 'flex' : 'none';
  if (customWrap) customWrap.style.display = (pt === 'custom') ? 'flex' : 'none';
}

function onTransportPendingSessionChange() {
  const sessEl = document.getElementById('tr_pending_f_session');
  if (!sessEl) return;
  transportPendingState.session = sessEl.value;
  const sessionMonths = getTransportAcademicMonths(transportPendingState.session);
  transportPendingState.month = sessionMonths[0];
  transportPendingState.fromMonth = sessionMonths[0];
  transportPendingState.toMonth = sessionMonths[sessionMonths.length - 1];

  populateTransportPendingDropdowns();
  renderTransportPendingDues();
}

function onTransportPendingPeriodTypeChange() {
  const ptEl = document.getElementById('tr_pending_f_period_type');
  if (!ptEl) return;
  transportPendingState.periodType = ptEl.value;
  updateTransportPendingPeriodVisibility();
  renderTransportPendingDues();
}

function applyTransportPendingFilters() {
  const sessEl = document.getElementById('tr_pending_f_session');
  const ptEl = document.getElementById('tr_pending_f_period_type');
  const moEl = document.getElementById('tr_pending_f_month');
  const fromMoEl = document.getElementById('tr_pending_f_from_month');
  const toMoEl = document.getElementById('tr_pending_f_to_month');
  const clsEl = document.getElementById('tr_pending_f_class');
  const stopEl = document.getElementById('tr_pending_f_stop');
  const stEl = document.getElementById('tr_pending_f_status');
  const srchEl = document.getElementById('tr_pending_f_search');

  if (sessEl) transportPendingState.session = sessEl.value;
  if (ptEl) transportPendingState.periodType = ptEl.value;
  if (moEl) transportPendingState.month = moEl.value;
  if (fromMoEl) transportPendingState.fromMonth = fromMoEl.value;
  if (toMoEl) transportPendingState.toMonth = toMoEl.value;
  if (clsEl) transportPendingState.class = clsEl.value;
  if (stopEl) transportPendingState.stop = stopEl.value;
  if (stEl) transportPendingState.status = stEl.value;
  if (srchEl) transportPendingState.search = srchEl.value.trim().toLowerCase();

  updateTransportPendingPeriodVisibility();
  renderTransportPendingDues();
}

function resetTransportPendingFilters() {
  transportPendingState.session = transportState.activeSession || getAuthoritativeActiveSession();
  const sessionMonths = getTransportAcademicMonths(transportPendingState.session);
  transportPendingState.periodType = 'month';
  transportPendingState.month = transportState.activeMonth || sessionMonths[0];
  transportPendingState.fromMonth = sessionMonths[0];
  transportPendingState.toMonth = sessionMonths[sessionMonths.length - 1];
  transportPendingState.class = 'all';
  transportPendingState.stop = 'all';
  transportPendingState.status = 'all';
  transportPendingState.search = '';

  populateTransportPendingDropdowns();
  renderTransportPendingDues();
}

function renderTransportPendingDues() {
  const tbody = document.getElementById('tr_pending_tbody');
  const statAmt = document.getElementById('tr_pending_stat_amount');
  const statSt = document.getElementById('tr_pending_stat_students');
  const statEnt = document.getElementById('tr_pending_stat_entries');
  const statPer = document.getElementById('tr_pending_stat_period');
  const footCount = document.getElementById('tr_pending_footer_count');

  const assignments = (DB.transport && DB.transport.assignments) ? DB.transport.assignments : {};
  const activeStudents = getActiveTransportStudents();
  const curMonthSortKey = getFeeMonthSortKey(getCurrentMonthKey());
  const sessionMonths = getTransportAcademicMonths(transportPendingState.session);

  let targetMonths = [];
  let periodLabel = '';

  if (transportPendingState.periodType === 'month') {
    targetMonths = [transportPendingState.month];
    periodLabel = `Session ${transportPendingState.session} • ${transportPendingState.month}`;
  } else if (transportPendingState.periodType === 'session') {
    targetMonths = sessionMonths;
    periodLabel = `Session ${transportPendingState.session} • Full Session`;
  } else {
    // Custom month range
    const fromIdx = sessionMonths.indexOf(transportPendingState.fromMonth);
    const toIdx = sessionMonths.indexOf(transportPendingState.toMonth);
    if (fromIdx !== -1 && toIdx !== -1 && fromIdx <= toIdx) {
      targetMonths = sessionMonths.slice(fromIdx, toIdx + 1);
    } else {
      targetMonths = sessionMonths;
    }
    periodLabel = `Session ${transportPendingState.session} • ${transportPendingState.fromMonth} to ${transportPendingState.toMonth}`;
  }

  const rows = [];

  activeStudents.forEach(st => {
    // Class filter check
    if (transportPendingState.class !== 'all') {
      if (st.cls !== transportPendingState.class) return;
    }

    const assign = assignments[st.id];
    if (!assign) return;

    // Stop filter check
    if (transportPendingState.stop !== 'all') {
      const stp = transportPendingState.stop.toLowerCase();
      const pMatch = String(assign.pickupStopName || '').toLowerCase() === stp;
      const dMatch = String(assign.dropStopName || '').toLowerCase() === stp;
      if (!pMatch && !dMatch) return;
    }

    // Quick search check
    if (transportPendingState.search) {
      const q = String(transportPendingState.search).trim().toLowerCase();
      const nMatch = String(st.name || '').toLowerCase().includes(q);
      const aMatch = String(st.admno || '').toLowerCase().includes(q);
      const sMatch = String(assign.pickupStopName || '').toLowerCase().includes(q);
      if (!nMatch && !aMatch && !sMatch) return;
    }

    const stClass = st.cls + (st.section ? ' ' + st.section : '');
    const monthlyFee = safeNum(assign.monthlyFee, 0);

    if (transportPendingState.periodType === 'month') {
      // Single month view
      const m = targetMonths[0];
      const coversMonth = isMonthInAssignmentPeriod(m, assign.effectiveFrom, assign.stoppedAt, assign.active);
      if (!coversMonth && !assign.active) return;

      const mSortKey = getFeeMonthSortKey(m);
      const isFuture = mSortKey > curMonthSortKey;
      const { paid, discount } = getStudentMonthTransportAccounting(st.id, m);
      const pending = (coversMonth && !isFuture) ? Math.max(0, monthlyFee - discount - paid) : 0;

      if (pending <= 0) return; // Only pending dues

      // Payment Status filter check: 'all' | 'due' (fully due, paid == 0) | 'partial' (paid > 0)
      if (transportPendingState.status === 'due' && paid > 0) return;
      if (transportPendingState.status === 'partial' && paid === 0) return;

      rows.push({
        studentId: st.id,
        name: st.name,
        admNo: st.admno,
        class: stClass,
        rawClass: st.cls,
        pickup: assign.pickupStopName || '-',
        monthlyFee: coversMonth ? monthlyFee : 0,
        paid,
        discount,
        pending,
        pendingPeriod: m,
        pendingMonths: [m],
        status: (paid > 0 ? 'Partial' : 'Due')
      });
    } else {
      // Full session or custom range view
      let studentPendingSum = 0;
      let studentPaidSum = 0;
      let studentDiscountSum = 0;
      const unpaidMonths = [];

      targetMonths.forEach(m => {
        const coversMonth = isMonthInAssignmentPeriod(m, assign.effectiveFrom, assign.stoppedAt, assign.active);
        const mSortKey = getFeeMonthSortKey(m);
        const isFuture = mSortKey > curMonthSortKey;
        if (!coversMonth || isFuture) return;

        const { paid, discount } = getStudentMonthTransportAccounting(st.id, m);
        const bal = Math.max(0, monthlyFee - discount - paid);
        if (bal > 0) {
          studentPendingSum += bal;
          unpaidMonths.push(m);
          studentPaidSum += paid;
          studentDiscountSum += discount;
        }
      });

      if (studentPendingSum <= 0) return; // Only pending dues

      if (transportPendingState.status === 'due' && studentPaidSum > 0) return;
      if (transportPendingState.status === 'partial' && studentPaidSum === 0) return;

      const formattedRange = formatCompactTransportMonthRangeShort(unpaidMonths);

      rows.push({
        studentId: st.id,
        name: st.name,
        admNo: st.admno,
        class: stClass,
        rawClass: st.cls,
        pickup: assign.pickupStopName || '-',
        monthlyFee,
        paid: studentPaidSum,
        discount: studentDiscountSum,
        pending: studentPendingSum,
        pendingPeriod: formattedRange,
        pendingMonths: unpaidMonths,
        status: (studentPaidSum > 0 ? 'Partial' : 'Due')
      });
    }
  });

  cachedTransportPendingRows = rows;

  const totalPendingAmount = rows.reduce((acc, r) => acc + safeNum(r.pending, 0), 0);
  const totalStudents = new Set(rows.map(r => r.studentId)).size;
  const totalEntries = rows.reduce((acc, r) => acc + (r.pendingMonths ? r.pendingMonths.length : 1), 0);

  if (statAmt) statAmt.textContent = safeCurrency(totalPendingAmount);
  if (statSt) statSt.textContent = String(totalStudents);
  if (statEnt) statEnt.textContent = String(totalEntries);
  if (statPer) statPer.textContent = periodLabel;
  if (footCount) footCount.textContent = `Showing ${rows.length} student record(s) with pending dues`;

  if (!tbody) return;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;padding:36px 20px;color:#64748b;font-size:13px">
      No students with pending transport dues found matching the selected filters.
    </td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((r, idx) => {
    const badgeClass = (r.status === 'Partial') ? 'tr-badge-partial' : 'tr-badge-due';
    return `<tr>
      <td style="color:#64748b;font-weight:600;text-align:center">${idx + 1}</td>
      <td style="font-weight:700;color:#0f172a">${escapeHtml(r.name)}</td>
      <td style="color:#475569;font-weight:600">${escapeHtml(r.admNo)}</td>
      <td style="color:#475569">${escapeHtml(r.class)}</td>
      <td style="color:#1e293b">${escapeHtml(r.pickup)}</td>
      <td class="text-right" style="font-weight:600">${safeCurrency(r.monthlyFee)}</td>
      <td class="text-right" style="font-weight:600;color:#16a34a">${safeCurrency(r.paid)}</td>
      <td class="text-right" style="font-weight:700;color:#dc2626">${safeCurrency(r.pending)}</td>
      <td style="color:#475569;font-weight:600">
        <div>${escapeHtml(r.pendingPeriod)}</div>
        <span class="tr-badge ${badgeClass}" style="margin-top:3px;font-size:10px">${r.status}</span>
      </td>
      <td class="text-center">
        <div style="display:flex;align-items:center;justify-content:center;gap:6px">
          <button class="btn bp bsm" onclick="openCollectFromPendingModal(${r.studentId})" style="padding:3px 9px;font-size:11.5px">Collect Fee</button>
          <button class="btn bo bsm" onclick="openDetailsFromPendingModal(${r.studentId})" style="padding:3px 8px;font-size:11.5px">View Details</button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function openCollectFromPendingModal(studentId) {
  closeM('modalTransportPendingDues');
  if (typeof openCollectTransportModal === 'function') {
    openCollectTransportModal(studentId);
  }
}

function openDetailsFromPendingModal(studentId) {
  closeM('modalTransportPendingDues');
  if (typeof openStudentTransportDetailsModal === 'function') {
    openStudentTransportDetailsModal(studentId);
  }
}

// ============================================================
// MODAL 7: TRANSPORT COLLECTION DETAILS
// ============================================================

var transportCollectionState = {
  session: '',
  periodType: 'month', // 'month' | 'session' | 'custom'
  month: '',
  fromDate: '',
  toDate: '',
  class: 'all',
  stop: 'all',
  search: ''
};
var cachedTransportCollectionRows = [];

function openTransportCollectionDetailsModal() {
  const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
  if (!transportCollectionState.session) {
    transportCollectionState.session = activeSess;
  }
  const sessionMonths = getTransportAcademicMonths(transportCollectionState.session);
  if (!transportCollectionState.month || !sessionMonths.includes(transportCollectionState.month)) {
    transportCollectionState.month = (transportState.activeMonth && sessionMonths.includes(transportState.activeMonth))
      ? transportState.activeMonth
      : sessionMonths[0];
  }

  // Set default dates for custom date range (e.g. start of current month to today)
  if (!transportCollectionState.fromDate) {
    const now = new Date();
    const yr = now.getFullYear();
    const mo = String(now.getMonth() + 1).padStart(2, '0');
    transportCollectionState.fromDate = `${yr}-${mo}-01`;
    transportCollectionState.toDate = now.toISOString().slice(0, 10);
  }

  // Inherit class and stop filters from main transport state if default
  if (transportCollectionState.class === 'all' && transportState.activeClass !== 'all') {
    transportCollectionState.class = transportState.activeClass;
  }
  if (transportCollectionState.stop === 'all' && transportState.activeStop !== 'all') {
    transportCollectionState.stop = transportState.activeStop;
  }

  populateTransportCollectionDropdowns();
  renderTransportCollectionDetails();
  openM('modalTransportCollectionDetails');
}

function populateTransportCollectionDropdowns() {
  // 1. Session Dropdown
  const sessEl = document.getElementById('tr_collection_f_session');
  if (sessEl) {
    const activeSess = transportState.activeSession || getAuthoritativeActiveSession();
    const sessionList = [activeSess];
    if (Array.isArray(DB.sessions)) {
      DB.sessions.forEach(s => {
        const sName = (typeof s === 'string' ? s : s.name);
        if (sName && !sessionList.includes(sName)) sessionList.push(sName);
      });
    }
    const [curStartY] = parseSessionYears(activeSess);
    for (let offset = 1; offset <= 3; offset++) {
      const prevS = `${curStartY - offset}–${String(curStartY - offset + 1).slice(2)}`;
      if (!sessionList.includes(prevS)) sessionList.push(prevS);
    }
    sessionList.sort((a, b) => {
      if (a === activeSess) return -1;
      if (b === activeSess) return 1;
      const [yA] = parseSessionYears(a);
      const [yB] = parseSessionYears(b);
      return yB - yA;
    });
    sessEl.innerHTML = sessionList.map(s => `<option value="${s}" ${s === transportCollectionState.session ? 'selected' : ''}>Session ${s}</option>`).join('');
  }

  // 2. Period Type
  const ptEl = document.getElementById('tr_collection_f_period_type');
  if (ptEl) ptEl.value = transportCollectionState.periodType;

  // 3. Month Dropdown
  const sessionMonths = getTransportAcademicMonths(transportCollectionState.session);
  const moEl = document.getElementById('tr_collection_f_month');
  if (moEl) {
    moEl.innerHTML = sessionMonths.map(m => `<option value="${m}" ${m === transportCollectionState.month ? 'selected' : ''}>${m}</option>`).join('');
  }

  // 4. Custom Date Range inputs
  const fromDateEl = document.getElementById('tr_collection_f_from_date');
  if (fromDateEl) fromDateEl.value = transportCollectionState.fromDate || '';
  const toDateEl = document.getElementById('tr_collection_f_to_date');
  if (toDateEl) toDateEl.value = transportCollectionState.toDate || '';

  // 5. Class Dropdown
  const clsEl = document.getElementById('tr_collection_f_class');
  if (clsEl) {
    let opts = '<option value="all">All Classes</option>';
    CLASSES.forEach(c => {
      const lbl = (c === 'NC' ? 'Nursery' : (c === 'LKG' || c === 'UKG' ? c : 'Class ' + c));
      opts += `<option value="${c}" ${c === transportCollectionState.class ? 'selected' : ''}>${lbl}</option>`;
    });
    clsEl.innerHTML = opts;
  }

  // 6. Stop Dropdown
  const stopEl = document.getElementById('tr_collection_f_stop');
  if (stopEl) {
    let opts = '<option value="all">All Stops</option>';
    const stops = (DB.transport && Array.isArray(DB.transport.stops)) ? DB.transport.stops : [];
    stops.forEach(s => {
      opts += `<option value="${escapeHtml(s.name)}" ${s.name === transportCollectionState.stop ? 'selected' : ''}>${escapeHtml(s.name)}${s.active === false ? ' (Inactive)' : ''}</option>`;
    });
    stopEl.innerHTML = opts;
  }

  // 7. Search Input
  const srchEl = document.getElementById('tr_collection_f_search');
  if (srchEl) srchEl.value = transportCollectionState.search;

  updateTransportCollectionPeriodVisibility();
}

function updateTransportCollectionPeriodVisibility() {
  const pt = transportCollectionState.periodType;
  const moWrap = document.getElementById('tr_collection_month_wrap');
  const customWrap = document.getElementById('tr_collection_custom_range_wrap');
  if (moWrap) moWrap.style.display = (pt === 'month') ? 'flex' : 'none';
  if (customWrap) customWrap.style.display = (pt === 'custom') ? 'flex' : 'none';
}

function onTransportCollectionSessionChange() {
  const sessEl = document.getElementById('tr_collection_f_session');
  if (!sessEl) return;
  transportCollectionState.session = sessEl.value;
  const sessionMonths = getTransportAcademicMonths(transportCollectionState.session);
  transportCollectionState.month = sessionMonths[0];

  populateTransportCollectionDropdowns();
  renderTransportCollectionDetails();
}

function onTransportCollectionPeriodTypeChange() {
  const ptEl = document.getElementById('tr_collection_f_period_type');
  if (!ptEl) return;
  transportCollectionState.periodType = ptEl.value;
  updateTransportCollectionPeriodVisibility();
  renderTransportCollectionDetails();
}

function applyTransportCollectionFilters() {
  const sessEl = document.getElementById('tr_collection_f_session');
  const ptEl = document.getElementById('tr_collection_f_period_type');
  const moEl = document.getElementById('tr_collection_f_month');
  const fromDateEl = document.getElementById('tr_collection_f_from_date');
  const toDateEl = document.getElementById('tr_collection_f_to_date');
  const clsEl = document.getElementById('tr_collection_f_class');
  const stopEl = document.getElementById('tr_collection_f_stop');
  const srchEl = document.getElementById('tr_collection_f_search');

  if (sessEl) transportCollectionState.session = sessEl.value;
  if (ptEl) transportCollectionState.periodType = ptEl.value;
  if (moEl) transportCollectionState.month = moEl.value;
  if (fromDateEl) transportCollectionState.fromDate = fromDateEl.value;
  if (toDateEl) transportCollectionState.toDate = toDateEl.value;
  if (clsEl) transportCollectionState.class = clsEl.value;
  if (stopEl) transportCollectionState.stop = stopEl.value;
  if (srchEl) transportCollectionState.search = srchEl.value.trim().toLowerCase();

  updateTransportCollectionPeriodVisibility();
  renderTransportCollectionDetails();
}

function resetTransportCollectionFilters() {
  transportCollectionState.session = transportState.activeSession || getAuthoritativeActiveSession();
  const sessionMonths = getTransportAcademicMonths(transportCollectionState.session);
  transportCollectionState.periodType = 'month';
  transportCollectionState.month = transportState.activeMonth || sessionMonths[0];
  const now = new Date();
  const yr = now.getFullYear();
  const mo = String(now.getMonth() + 1).padStart(2, '0');
  transportCollectionState.fromDate = `${yr}-${mo}-01`;
  transportCollectionState.toDate = now.toISOString().slice(0, 10);
  transportCollectionState.class = 'all';
  transportCollectionState.stop = 'all';
  transportCollectionState.search = '';

  populateTransportCollectionDropdowns();
  renderTransportCollectionDetails();
}

function parsePaymentDateToISO(dateVal, timestampVal) {
  if (timestampVal) {
    const d = new Date(timestampVal);
    if (!isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
  }
  if (dateVal && typeof dateVal === 'string') {
    const d = new Date(dateVal);
    if (!isNaN(d.getTime())) {
      const yr = d.getFullYear();
      const mo = String(d.getMonth() + 1).padStart(2, '0');
      const da = String(d.getDate()).padStart(2, '0');
      return `${yr}-${mo}-${da}`;
    }
    const dmParts = dateVal.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (dmParts) {
      return `${dmParts[3]}-${dmParts[2].padStart(2, '0')}-${dmParts[1].padStart(2, '0')}`;
    }
  }
  return '';
}

function renderTransportCollectionDetails() {
  const tbody = document.getElementById('tr_collection_tbody');
  const statAmt = document.getElementById('tr_collection_stat_amount');
  const statSt = document.getElementById('tr_collection_stat_students');
  const statTx = document.getElementById('tr_collection_stat_transactions');
  const statPer = document.getElementById('tr_collection_stat_period');
  const footCount = document.getElementById('tr_collection_footer_count');

  const payments = (DB.transport && Array.isArray(DB.transport.payments)) ? DB.transport.payments : [];
  const validPayments = payments.filter(p => isValidTransportPayment(p));

  const selSession = transportCollectionState.session;
  const periodType = transportCollectionState.periodType;
  const selMonth = transportCollectionState.month;
  const targetKey = displayToMonthKey(selMonth);

  let periodLabel = '';
  if (periodType === 'month') {
    periodLabel = `Session ${selSession} • ${selMonth}`;
  } else if (periodType === 'session') {
    periodLabel = `Session ${selSession} • Full Session`;
  } else {
    periodLabel = `Date: ${transportCollectionState.fromDate || 'Start'} to ${transportCollectionState.toDate || 'End'}`;
  }

  const rows = [];

  validPayments.forEach(p => {
    // 1. Session check: does this payment belong to the selected session?
    const hasSessionAllocation = Array.isArray(p.allocations) && p.allocations.some(a => a.session === selSession);
    const matchesSession = p.session === selSession || hasSessionAllocation || (!p.session && !p.allocations);

    let amountCollected = 0;
    let feePeriod = '';

    if (periodType === 'month') {
      // Month-wise mode: only include if this payment covered/allocated to selMonth
      if (Array.isArray(p.allocations) && p.allocations.length > 0) {
        const matchingAllocs = p.allocations.filter(al => {
          const alKey = displayToMonthKey(al.month);
          return al.month === selMonth || alKey === targetKey;
        });
        if (matchingAllocs.length === 0) return;
        amountCollected = matchingAllocs.reduce((sum, al) => sum + safeNum(al.paidAllocated, 0), 0);
        if (amountCollected <= 0) return;
        feePeriod = selMonth;
      } else {
        // Legacy payment record
        const mKey = displayToMonthKey(p.month + (p.year ? ' ' + p.year : ''));
        const inMonthsArray = Array.isArray(p.months) && p.months.some(m => displayToMonthKey(m) === targetKey);
        if (mKey !== targetKey && !inMonthsArray && p.month !== selMonth) return;
        amountCollected = safeNum(p.amountReceived !== undefined ? p.amountReceived : p.amount, 0);
        feePeriod = selMonth;
      }
    } else if (periodType === 'session') {
      // Full session mode
      if (!matchesSession) return;
      amountCollected = safeNum(p.amountReceived !== undefined ? p.amountReceived : p.amount, 0);
      const months = p.months || (Array.isArray(p.allocations) ? p.allocations.map(a => a.month) : (p.month ? [p.month + (p.year ? ' ' + p.year : '')] : []));
      feePeriod = formatCompactTransportMonthRange(months);
    } else {
      // Custom date range mode
      const paymentDateISO = parsePaymentDateToISO(p.date, p.timestamp);
      if (transportCollectionState.fromDate && paymentDateISO && paymentDateISO < transportCollectionState.fromDate) return;
      if (transportCollectionState.toDate && paymentDateISO && paymentDateISO > transportCollectionState.toDate) return;
      amountCollected = safeNum(p.amountReceived !== undefined ? p.amountReceived : p.amount, 0);
      const months = p.months || (Array.isArray(p.allocations) ? p.allocations.map(a => a.month) : (p.month ? [p.month + (p.year ? ' ' + p.year : '')] : []));
      feePeriod = formatCompactTransportMonthRange(months);
    }

    if (amountCollected <= 0) return;

    // 2. Class check
    const stClass = p.class || '';
    if (transportCollectionState.class !== 'all') {
      const cStr = String(stClass).trim();
      const targetCls = transportCollectionState.class;
      if (cStr !== targetCls && !cStr.startsWith(targetCls + ' ') && !cStr.startsWith(targetCls + '-')) {
        return;
      }
    }

    // 3. Stop check
    if (transportCollectionState.stop !== 'all') {
      const stp = transportCollectionState.stop.toLowerCase();
      const pMatch = String(p.pickup || '').toLowerCase() === stp;
      const dMatch = String(p.drop || '').toLowerCase() === stp;
      if (!pMatch && !dMatch) return;
    }

    // 4. Quick search check
    if (transportCollectionState.search) {
      const q = String(transportCollectionState.search).trim().toLowerCase();
      const nMatch = String(p.studentName || '').toLowerCase().includes(q);
      const aMatch = String(p.admNo || '').toLowerCase().includes(q);
      const rMatch = String(p.receiptNo || '').toLowerCase().includes(q);
      const sMatch = String(p.pickup || '').toLowerCase().includes(q);
      if (!nMatch && !aMatch && !rMatch && !sMatch) return;
    }

    rows.push({
      id: p.id,
      receiptNo: p.receiptNo,
      date: p.date || '–',
      timestamp: p.timestamp || '',
      studentId: p.studentId,
      studentName: p.studentName || 'Student',
      admNo: p.admNo || '-',
      class: stClass,
      pickup: p.pickup || '-',
      feePeriod: feePeriod || '-',
      amountCollected,
      mode: p.paymentMode || 'Cash'
    });
  });

  // Sort: most recent first (by receipt sequence or date)
  rows.sort((a, b) => {
    if (a.timestamp && b.timestamp) return b.timestamp.localeCompare(a.timestamp);
    return String(b.receiptNo).localeCompare(String(a.receiptNo), undefined, { numeric: true });
  });

  cachedTransportCollectionRows = rows;

  const totalAmountCollected = rows.reduce((acc, r) => acc + safeNum(r.amountCollected, 0), 0);
  const distinctStudents = new Set(rows.map(r => r.studentId || r.admNo)).size;
  const totalTransactions = rows.length;

  if (statAmt) statAmt.textContent = safeCurrency(totalAmountCollected);
  if (statSt) statSt.textContent = String(distinctStudents);
  if (statTx) statTx.textContent = String(totalTransactions);
  if (statPer) statPer.textContent = periodLabel;
  if (footCount) footCount.textContent = `Showing ${rows.length} payment transaction(s)`;

  if (!tbody) return;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;padding:36px 20px;color:#64748b;font-size:13px">
      No transport collection records match the selected filters.
    </td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((r, idx) => {
    return `<tr>
      <td style="color:#64748b;font-weight:600;text-align:center">${idx + 1}</td>
      <td style="font-weight:700;color:#0f172a">${escapeHtml(r.studentName)}</td>
      <td style="color:#475569;font-weight:600">${escapeHtml(r.admNo)}</td>
      <td style="color:#475569">${escapeHtml(r.class)}</td>
      <td style="color:#1e293b">${escapeHtml(r.pickup)}</td>
      <td style="color:#1e293b;font-weight:600">${escapeHtml(r.feePeriod)}</td>
      <td class="text-right" style="font-weight:700;color:#059669">${safeCurrency(r.amountCollected)}</td>
      <td class="text-center" style="color:#475569">${escapeHtml(r.date)}</td>
      <td style="font-weight:600;color:#1e293b">
        <code style="background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:11px">${escapeHtml(r.receiptNo)}</code>
      </td>
      <td class="text-center">
        <div style="display:flex;align-items:center;justify-content:center;gap:6px">
          <button class="btn bo bsm" onclick="viewReceiptFromCollectionModal('${escapeHtml(r.receiptNo)}')" style="padding:3px 8px;font-size:11.5px">View Receipt</button>
          <button class="btn bo bsm" onclick="openLedgerFromCollectionModal(${r.studentId})" style="padding:3px 8px;font-size:11.5px">Student Ledger</button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function viewReceiptFromCollectionModal(receiptNo) {
  closeM('modalTransportCollectionDetails');
  if (typeof viewTransportReceiptByNo === 'function') {
    viewTransportReceiptByNo(receiptNo);
  }
}

function openLedgerFromCollectionModal(studentId) {
  closeM('modalTransportCollectionDetails');
  if (typeof openStudentFeeDetailsModal === 'function') {
    openStudentFeeDetailsModal(studentId);
  }
}

// ============================================================
// EXPORT & PRINT: TRANSPORT PENDING DUES
// ============================================================

async function exportTransportPendingDuesCSV() {
  const rows = cachedTransportPendingRows || [];
  if (!rows.length) {
    showToast('No pending transport records to export for current filters!', 'warning');
    return;
  }

  let csv = 'No,Admission No,Student Name,Class,Pickup Stop,Monthly Fee,Paid Amount,Pending Amount,Pending Period,Status\n';
  rows.forEach((r, idx) => {
    const adm = (r.admNo || '').replace(/"/g, '""');
    const name = (r.name || '').replace(/"/g, '""');
    const cls = (r.class || '').replace(/"/g, '""');
    const stop = (r.pickup || '').replace(/"/g, '""');
    const fee = safeNum(r.monthlyFee, 0);
    const paid = safeNum(r.paid, 0);
    const pending = safeNum(r.pending, 0);
    const period = (r.pendingPeriod || '').replace(/"/g, '""');
    const st = (r.status || '').replace(/"/g, '""');
    csv += `${idx + 1},"${adm}","${name}","${cls}","${stop}",${fee},${paid},${pending},"${period}","${st}"\n`;
  });

  const sessSafe = (transportPendingState.session || '2026-27').replace(/[^a-zA-Z0-9_-]/g, '_');
  await expCSV(`transport_pending_dues_${sessSafe}.csv`, csv);
}

function printTransportPendingDues() {
  const rows = cachedTransportPendingRows || [];
  if (!rows.length) {
    showToast('No pending transport records to print for current filters!', 'warning');
    return;
  }

  const s = DB.settings || {};
  const totalPending = rows.reduce((acc, r) => acc + safeNum(r.pending, 0), 0);
  const totalStudents = new Set(rows.map(r => r.studentId)).size;

  const filterSummary = `Session: ${transportPendingState.session} | View: ${transportPendingState.periodType === 'month' ? transportPendingState.month : (transportPendingState.periodType === 'session' ? 'Full Session' : transportPendingState.fromMonth + ' to ' + transportPendingState.toMonth)} | Class: ${transportPendingState.class === 'all' ? 'All Classes' : transportPendingState.class} | Stop: ${transportPendingState.stop === 'all' ? 'All Stops' : transportPendingState.stop}`;

  const html = `<!DOCTYPE html><html><head><title>Transport Pending Dues Report</title>
  <style>
    @page { size: A4 landscape; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .hdr { text-align: center; margin-bottom: 12px; border-bottom: 2px solid #dc2626; padding-bottom: 8px; }
    .sch-name { font-size: 17px; font-weight: 700; color: #dc2626; }
    .sch-sub { font-size: 11px; color: #555; margin-top: 2px; }
    .rep-title { font-size: 13.5px; font-weight: 700; margin-top: 6px; color: #0f172a; }
    .filters { font-size: 10.5px; color: #475569; margin-top: 3px; font-style: italic; }
    .stats-box { background: #fef2f2; border: 1px solid #fee2e2; border-radius: 6px; padding: 10px 14px; margin-bottom: 12px; display: flex; justify-content: space-between; font-size: 11.5px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 10.5px; }
    th { background: #dc2626; color: #fff; padding: 6px 8px; text-align: left; font-size: 11px; border: 1px solid #b91c1c; }
    td { padding: 5px 8px; border-bottom: 1px solid #e2e8f0; font-size: 10.5px; }
    tr:nth-child(even) { background: #f8fafc; }
    .text-right { text-align: right; }
    .text-center { text-align: center; }
    .footer { margin-top: 20px; padding-top: 10px; display: flex; justify-content: space-between; font-size: 10px; color: #64748b; border-top: 1px solid #e2e8f0; }
  </style>
  </head><body>
    <div class="hdr">
      <div class="sch-name">${escapeHtml(s.schoolName || 'School Management System')}</div>
      <div class="sch-sub">${escapeHtml(s.schoolAddr || '')} ${s.schoolPhone ? '| Phone: ' + escapeHtml(s.schoolPhone) : ''}</div>
      <div class="rep-title">Transport Pending Dues Report</div>
      <div class="filters">${escapeHtml(filterSummary)}</div>
      <div class="sch-sub" style="margin-top:2px">Generated on: ${new Date().toLocaleString('en-IN')}</div>
    </div>
    <div class="stats-box">
      <div><strong>Total Pending Dues:</strong> ₹ ${totalPending.toLocaleString('en-IN')}</div>
      <div><strong>Students with Dues:</strong> ${totalStudents.toLocaleString('en-IN')}</div>
      <div><strong>Total Records:</strong> ${rows.length.toLocaleString('en-IN')}</div>
    </div>
    <table>
      <thead>
        <tr>
          <th style="width:35px;text-align:center">#</th>
          <th style="width:85px">Adm No</th>
          <th>Student Name</th>
          <th style="width:75px">Class</th>
          <th>Pickup Stop</th>
          <th class="text-right" style="width:85px">Monthly Fee</th>
          <th class="text-right" style="width:85px">Paid (₹)</th>
          <th class="text-right" style="width:95px">Pending (₹)</th>
          <th style="width:130px">Pending Period</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((r, idx) => `
          <tr>
            <td class="text-center">${idx + 1}</td>
            <td><strong>${escapeHtml(r.admNo)}</strong></td>
            <td>${escapeHtml(r.name)}</td>
            <td>${escapeHtml(r.class)}</td>
            <td>${escapeHtml(r.pickup)}</td>
            <td class="text-right">₹ ${safeNum(r.monthlyFee, 0).toLocaleString('en-IN')}</td>
            <td class="text-right">₹ ${safeNum(r.paid, 0).toLocaleString('en-IN')}</td>
            <td class="text-right" style="font-weight:700;color:#dc2626">₹ ${safeNum(r.pending, 0).toLocaleString('en-IN')}</td>
            <td>${escapeHtml(r.pendingPeriod)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    <div class="footer">
      <span>SHIKSHA — Transport Management</span>
      <span>Authorized Signatory: <strong>${escapeHtml(s.principalName || 'Principal')}</strong></span>
      <span>Printed: ${new Date().toLocaleDateString('en-IN')}</span>
    </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) {
      w.document.write(html);
      w.document.close();
    }
  }
}

// ============================================================
// EXPORT & PRINT: TRANSPORT COLLECTION DETAILS
// ============================================================

async function exportTransportCollectionCSV() {
  const rows = cachedTransportCollectionRows || [];
  if (!rows.length) {
    showToast('No transport collection records to export for current filters!', 'warning');
    return;
  }

  let csv = 'No,Receipt No,Payment Date,Admission No,Student Name,Class,Pickup Stop,Fee Period,Amount Collected,Payment Mode\n';
  rows.forEach((r, idx) => {
    const rcpt = (r.receiptNo || '').replace(/"/g, '""');
    const dt = (r.date || '').replace(/"/g, '""');
    const adm = (r.admNo || '').replace(/"/g, '""');
    const name = (r.studentName || '').replace(/"/g, '""');
    const cls = (r.class || '').replace(/"/g, '""');
    const stop = (r.pickup || '').replace(/"/g, '""');
    const period = (r.feePeriod || '').replace(/"/g, '""');
    const amt = safeNum(r.amountCollected, 0);
    const md = (r.mode || 'Cash').replace(/"/g, '""');
    csv += `${idx + 1},"${rcpt}","${dt}","${adm}","${name}","${cls}","${stop}","${period}",${amt},"${md}"\n`;
  });

  const sessSafe = (transportCollectionState.session || '2026-27').replace(/[^a-zA-Z0-9_-]/g, '_');
  await expCSV(`transport_collection_report_${sessSafe}.csv`, csv);
}

function printTransportCollectionDetails() {
  const rows = cachedTransportCollectionRows || [];
  if (!rows.length) {
    showToast('No transport collection records to print for current filters!', 'warning');
    return;
  }

  const s = DB.settings || {};
  const totalCollected = rows.reduce((acc, r) => acc + safeNum(r.amountCollected, 0), 0);
  const distinctStudents = new Set(rows.map(r => r.studentId || r.admNo)).size;

  const filterSummary = `Session: ${transportCollectionState.session} | View: ${transportCollectionState.periodType === 'month' ? transportCollectionState.month : (transportCollectionState.periodType === 'session' ? 'Full Session' : transportCollectionState.fromDate + ' to ' + transportCollectionState.toDate)} | Class: ${transportCollectionState.class === 'all' ? 'All Classes' : transportCollectionState.class} | Stop: ${transportCollectionState.stop === 'all' ? 'All Stops' : transportCollectionState.stop}`;

  const html = `<!DOCTYPE html><html><head><title>Transport Fee Collection Report</title>
  <style>
    @page { size: A4 landscape; margin: 12mm 10mm; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; font-family: Arial, sans-serif; font-size: 11px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .hdr { text-align: center; margin-bottom: 12px; border-bottom: 2px solid #059669; padding-bottom: 8px; }
    .sch-name { font-size: 17px; font-weight: 700; color: #059669; }
    .sch-sub { font-size: 11px; color: #555; margin-top: 2px; }
    .rep-title { font-size: 13.5px; font-weight: 700; margin-top: 6px; color: #0f172a; }
    .filters { font-size: 10.5px; color: #475569; margin-top: 3px; font-style: italic; }
    .stats-box { background: #ecfdf5; border: 1px solid #d1fae5; border-radius: 6px; padding: 10px 14px; margin-bottom: 12px; display: flex; justify-content: space-between; font-size: 11.5px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 10.5px; }
    th { background: #059669; color: #fff; padding: 6px 8px; text-align: left; font-size: 11px; border: 1px solid #047857; }
    td { padding: 5px 8px; border-bottom: 1px solid #e2e8f0; font-size: 10.5px; }
    tr:nth-child(even) { background: #f8fafc; }
    .text-right { text-align: right; }
    .text-center { text-align: center; }
    .footer { margin-top: 20px; padding-top: 10px; display: flex; justify-content: space-between; font-size: 10px; color: #64748b; border-top: 1px solid #e2e8f0; }
  </style>
  </head><body>
    <div class="hdr">
      <div class="sch-name">${escapeHtml(s.schoolName || 'School Management System')}</div>
      <div class="sch-sub">${escapeHtml(s.schoolAddr || '')} ${s.schoolPhone ? '| Phone: ' + escapeHtml(s.schoolPhone) : ''}</div>
      <div class="rep-title">Transport Fee Collection Report</div>
      <div class="filters">${escapeHtml(filterSummary)}</div>
      <div class="sch-sub" style="margin-top:2px">Generated on: ${new Date().toLocaleString('en-IN')}</div>
    </div>
    <div class="stats-box">
      <div><strong>Total Collections:</strong> ₹ ${totalCollected.toLocaleString('en-IN')}</div>
      <div><strong>Students Who Paid:</strong> ${distinctStudents.toLocaleString('en-IN')}</div>
      <div><strong>Total Transactions:</strong> ${rows.length.toLocaleString('en-IN')}</div>
    </div>
    <table>
      <thead>
        <tr>
          <th style="width:35px;text-align:center">#</th>
          <th style="width:105px">Receipt No</th>
          <th style="width:85px;text-align:center">Date</th>
          <th style="width:80px">Adm No</th>
          <th>Student Name</th>
          <th style="width:75px">Class</th>
          <th>Pickup Stop</th>
          <th style="width:130px">Fee Period</th>
          <th class="text-right" style="width:95px">Amount (₹)</th>
          <th class="text-center" style="width:70px">Mode</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((r, idx) => `
          <tr>
            <td class="text-center">${idx + 1}</td>
            <td><strong>${escapeHtml(r.receiptNo)}</strong></td>
            <td class="text-center">${escapeHtml(r.date)}</td>
            <td>${escapeHtml(r.admNo)}</td>
            <td>${escapeHtml(r.studentName)}</td>
            <td>${escapeHtml(r.class)}</td>
            <td>${escapeHtml(r.pickup)}</td>
            <td>${escapeHtml(r.feePeriod)}</td>
            <td class="text-right" style="font-weight:700;color:#059669">₹ ${safeNum(r.amountCollected, 0).toLocaleString('en-IN')}</td>
            <td class="text-center">${escapeHtml(r.mode)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    <div class="footer">
      <span>SHIKSHA — Transport Management</span>
      <span>Authorized Signatory: <strong>${escapeHtml(s.principalName || 'Principal')}</strong></span>
      <span>Printed: ${new Date().toLocaleDateString('en-IN')}</span>
    </div>
  </body></html>`;

  if (isEl && window.electronAPI && window.electronAPI.printContent) {
    window.electronAPI.printContent(html);
  } else {
    const w = window.open('', '_blank');
    if (w) {
      w.document.write(html);
      w.document.close();
    }
  }
}

// ============================================================
// SINGLE-WINDOW STATE-GATED AUTHENTICATION & LOGIN CONTROLLER
// ============================================================
let _isAppAuthenticated = false;
let _hasLoadedDashboardData = false;
let _currentAuthUser = null;
let _lockoutTimerInterval = null;

function setAppAuthState(isAuthenticated, user = null) {
  _isAppAuthenticated = Boolean(isAuthenticated);
  _currentAuthUser = user;

  const authView = document.getElementById('authView');
  const appShell = document.getElementById('appShell');

  if (_isAppAuthenticated) {
    if (authView) authView.style.display = 'none';
    if (appShell) {
      appShell.style.display = 'flex';
      appShell.classList.add('active');
    }

    const usernameEl = document.getElementById('topUsername');
    if (usernameEl && user && user.username) {
      usernameEl.textContent = user.username;
    }
  } else {
    if (appShell) {
      appShell.style.display = 'none';
      appShell.classList.remove('active');
    }
    if (authView) authView.style.display = 'flex';
    resetLoginForm();
  }
}

function resetLoginForm() {
  clearLoginError();
  const uInput = document.getElementById('loginUsername');
  const pInput = document.getElementById('loginPassword');
  const btn = document.getElementById('btnAdminLogin');
  const spinner = document.getElementById('spinnerAdmin');
  const btnText = document.getElementById('btnTextAdmin');

  if (uInput) {
    uInput.removeAttribute('disabled');
    uInput.removeAttribute('readonly');
    uInput.disabled = false;
    uInput.readOnly = false;
    uInput.value = '';
  }
  if (pInput) {
    pInput.removeAttribute('disabled');
    pInput.removeAttribute('readonly');
    pInput.disabled = false;
    pInput.readOnly = false;
    pInput.value = '';
    pInput.type = 'password';
  }
  if (btn) {
    btn.removeAttribute('disabled');
    btn.disabled = false;
  }
  if (spinner) {
    spinner.style.display = 'none';
  }
  if (btnText) {
    btnText.textContent = '➔ Sign In';
  }

  // Restore active focus to username input without selecting text
  setTimeout(() => {
    if (uInput && document.activeElement !== pInput) {
      uInput.focus();
    }
  }, 60);
}

function attachLoginInputListeners() {
  ['loginUsername', 'loginPassword'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.removeAttribute('disabled');
    el.removeAttribute('readonly');
    el.disabled = false;
    el.readOnly = false;

    // Explicitly activate focus on pointer/mouse interactions
    el.addEventListener('pointerdown', function() {
      if (!this.disabled && !this.readOnly) {
        this.focus();
      }
    });
    el.addEventListener('mousedown', function() {
      if (!this.disabled && !this.readOnly) {
        this.focus();
      }
    });
    el.addEventListener('click', function() {
      if (!this.disabled && !this.readOnly) {
        this.focus();
      }
    });
  });
}

function showLoginError(msg) {
  const box = document.getElementById('errorBox');
  const msgEl = document.getElementById('errorMessage');
  if (msgEl) msgEl.textContent = msg;
  if (box) box.style.display = 'flex';
}

function clearLoginError() {
  const box = document.getElementById('errorBox');
  if (box) box.style.display = 'none';
}

function togglePasswordVisibility(inputId, btn) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const isPwd = input.type === 'password';
  input.type = isPwd ? 'text' : 'password';
  btn.innerHTML = isPwd
    ? '<svg width="20" height="20" viewBox="-1 -1 26 26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0 -11 -8 -11 -8a18.45 18.45 0 0 1 5.06 -5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1 -2.16 3.19m-6.72 -1.07a3 3 0 1 1 -4.24 -4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
    : '<svg width="20" height="20" viewBox="-1 -1 26 26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  input.focus();
}

function startLockoutCountdown(seconds) {
  clearInterval(_lockoutTimerInterval);
  let remaining = seconds;
  const btn = document.getElementById('btnAdminLogin');
  if (btn) btn.disabled = true;

  const pInput = document.getElementById('loginPassword');
  if (pInput) pInput.value = '';

  showLoginError(`Too many failed attempts. Account temporarily locked. Try again in ${remaining}s.`);

  _lockoutTimerInterval = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(_lockoutTimerInterval);
      if (btn) btn.disabled = false;
      clearLoginError();
    } else {
      showLoginError(`Too many failed attempts. Account temporarily locked. Try again in ${remaining}s.`);
    }
  }, 1000);
}

let _pendingFirstLoginUser = null;

async function handleAdminLogin(event) {
  if (event) event.preventDefault();
  clearLoginError();

  const uInput = document.getElementById('loginUsername');
  const pInput = document.getElementById('loginPassword');
  const username = (uInput?.value || '').trim();
  const password = pInput?.value || '';

  if (!username || !password) {
    showLoginError('Please enter both username and password.');
    return;
  }

  const btn = document.getElementById('btnAdminLogin');
  const spinner = document.getElementById('spinnerAdmin');
  const btnText = document.getElementById('btnTextAdmin');

  if (btn) btn.disabled = true;
  if (spinner) spinner.style.display = 'inline-block';
  if (btnText) btnText.textContent = 'Verifying...';

  try {
    if (window.electronAPI && window.electronAPI.authLogin) {
      const res = await window.electronAPI.authLogin({ username, password });
      if (res && res.success) {
        // Reset button for next session
        if (btn) btn.disabled = false;
        if (spinner) spinner.style.display = 'none';
        if (btnText) btnText.textContent = '➔ Sign In';

        if (res.user && res.user.mustChangePassword) {
          _pendingFirstLoginUser = res.user;
          showFirstLoginPasswordModal();
          return;
        }

        // Switch view immediately to dashboard when password change is not required
        setAppAuthState(true, res.user);

        // Load data asynchronously if not already loaded
        if (!_hasLoadedDashboardData) {
          try {
            await loadDB();
            fillDDs();
            renderDB();
            _hasLoadedDashboardData = true;
          } catch (dbErr) {
            console.error('Failed to load dashboard data:', dbErr);
            alert('Error loading school database: ' + dbErr.message);
          }
        } else {
          renderDB();
        }
      } else {
        if (btn) btn.disabled = false;
        if (spinner) spinner.style.display = 'none';
        if (btnText) btnText.textContent = '➔ Sign In';
        if (pInput) {
          pInput.value = '';
          pInput.focus();
        }
        if (res && res.lockoutSeconds) {
          startLockoutCountdown(res.lockoutSeconds);
        } else {
          showLoginError(res?.error || 'Invalid username or password');
        }
      }
    } else {
      showLoginError('Authentication service unavailable.');
      if (btn) btn.disabled = false;
      if (spinner) spinner.style.display = 'none';
      if (btnText) btnText.textContent = '➔ Sign In';
    }
  } catch (err) {
    if (btn) btn.disabled = false;
    if (spinner) spinner.style.display = 'none';
    if (btnText) btnText.textContent = '➔ Sign In';
    showLoginError('Error connecting to authentication service.');
  }
}

// Window & DOM Lifecycle event handlers ensuring inputs are responsive after logout or window re-focus
window.addEventListener('focus', () => {
  if (!_isAppAuthenticated) {
    const uInput = document.getElementById('loginUsername');
    const pInput = document.getElementById('loginPassword');
    if (uInput) {
      uInput.disabled = false;
      uInput.readOnly = false;
    }
    if (pInput) {
      pInput.disabled = false;
      pInput.readOnly = false;
    }
  }
});

// Click delegation on input-container to guarantee input focus registration
document.addEventListener('click', (e) => {
  if (!_isAppAuthenticated) {
    const container = e.target.closest('.input-container');
    if (container && !e.target.closest('button')) {
      const inp = container.querySelector('input');
      if (inp && !inp.disabled && !inp.readOnly) {
        inp.focus();
      }
    }
  }
});

async function checkAuthAndEnforcePasswordChange() {
  try {
    if (!window.electronAPI || !window.electronAPI.authGetStatus) return;
    const status = await window.electronAPI.authGetStatus();
    if (!status || !status.isAuthenticated) {
      setAppAuthState(false);
      return;
    }
    if (status.mustChangePassword) {
      _pendingFirstLoginUser = status.user;
      showFirstLoginPasswordModal();
      return;
    }
    setAppAuthState(true, status.user);
  } catch (err) {
    console.warn('Auth status check error:', err);
  }
}

function openChangePasswordModal() {
  const overlay = document.getElementById('firstLoginOverlay');
  if (!overlay) return;
  const titleEl = document.getElementById('flTitle');
  const subEl = document.getElementById('flSubtitle');
  const closeBtn = document.getElementById('flCloseBtn');
  const cancelBtn = document.getElementById('flCancelBtn');
  const errBox = document.getElementById('flErrorBox');

  if (titleEl) titleEl.textContent = 'Change Login Password';
  if (subEl) subEl.textContent = 'Update your administrator password for SHIKSHA.';
  if (closeBtn) closeBtn.style.display = 'flex';
  if (cancelBtn) cancelBtn.style.display = 'inline-block';
  if (errBox) errBox.style.display = 'none';

  const cp = document.getElementById('flCurrentPwd');
  const np = document.getElementById('flNewPwd');
  const rp = document.getElementById('flConfirmPwd');
  if (cp) cp.value = '';
  if (np) np.value = '';
  if (rp) rp.value = '';

  overlay.style.display = 'flex';
  setTimeout(() => {
    if (cp) cp.focus();
  }, 100);
}

function closeChangePasswordModal() {
  const overlay = document.getElementById('firstLoginOverlay');
  if (overlay) overlay.style.display = 'none';
}

function showFirstLoginPasswordModal() {
  const overlay = document.getElementById('firstLoginOverlay');
  if (overlay) {
    const titleEl = document.getElementById('flTitle');
    const subEl = document.getElementById('flSubtitle');
    const closeBtn = document.getElementById('flCloseBtn');
    const cancelBtn = document.getElementById('flCancelBtn');
    const errBox = document.getElementById('flErrorBox');
    const cp = document.getElementById('flCurrentPwd');
    const np = document.getElementById('flNewPwd');
    const rp = document.getElementById('flConfirmPwd');
    if (titleEl) titleEl.textContent = 'Set your own password';
    if (subEl) subEl.textContent = 'This account still uses the starting password. Choose a new one before you continue.';
    if (closeBtn) closeBtn.style.display = 'none';
    if (cancelBtn) cancelBtn.style.display = 'none';
    if (errBox) errBox.style.display = 'none';
    if (cp) cp.value = '';
    if (np) np.value = '';
    if (rp) rp.value = '';
    overlay.style.display = 'flex';
    setTimeout(() => {
      document.getElementById('flCurrentPwd')?.focus();
    }, 100);
  }
}

function toggleFlPwd(id, btn) {
  const input = document.getElementById(id);
  if (!input) return;
  const isPwd = input.type === 'password';
  input.type = isPwd ? 'text' : 'password';
  btn.innerHTML = isPwd
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
}

async function handleFirstLoginPasswordChange(event) {
  event.preventDefault();
  const currentPassword = document.getElementById('flCurrentPwd').value;
  const newPassword = document.getElementById('flNewPwd').value;
  const confirmPassword = document.getElementById('flConfirmPwd').value;
  const errBox = document.getElementById('flErrorBox');
  const submitBtn = document.getElementById('flSubmitBtn');

  if (errBox) errBox.style.display = 'none';

  if (!currentPassword) {
    if (errBox) {
      errBox.textContent = 'Please enter your current password.';
      errBox.style.display = 'block';
    }
    return;
  }

  if (newPassword.length < 8) {
    if (errBox) {
      errBox.textContent = 'New password must be at least 8 characters long.';
      errBox.style.display = 'block';
    }
    return;
  }

  if (newPassword !== confirmPassword) {
    if (errBox) {
      errBox.textContent = 'Repeat password does not match new password.';
      errBox.style.display = 'block';
    }
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Saving...';

  try {
    const res = await window.electronAPI.authChangePassword({ currentPassword, newPassword, confirmPassword });
    if (res && res.success) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save password';
      const overlay = document.getElementById('firstLoginOverlay');
      if (overlay) overlay.style.display = 'none';

      if (!_isAppAuthenticated) {
        const userToLoad = _pendingFirstLoginUser
          ? { ..._pendingFirstLoginUser, mustChangePassword: false }
          : { username: 'admin', role: 'admin', mustChangePassword: false };
        _pendingFirstLoginUser = null;
        setAppAuthState(true, userToLoad);
        if (!_hasLoadedDashboardData) {
          try {
            await loadDB();
            fillDDs();
            renderDB();
            _hasLoadedDashboardData = true;
          } catch (dbErr) {
            console.error('Failed to load dashboard data:', dbErr);
            alert('Error loading school database: ' + dbErr.message);
          }
        } else {
          renderDB();
        }
      }

      if (typeof toast === 'function') {
        toast('Password updated successfully!', 'success');
      }
    } else {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save password';
      if (errBox) {
        errBox.textContent = res?.error || 'Failed to update password.';
        errBox.style.display = 'block';
      }
    }
  } catch (err) {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Save password';
    if (errBox) {
      errBox.textContent = 'Error connecting to authentication service.';
      errBox.style.display = 'block';
    }
  }
}

function handleAppLogout() {
  const overlay = document.getElementById('logoutConfirmOverlay');
  if (overlay) {
    overlay.style.display = 'flex';
  } else {
    confirmAppLogout();
  }
}

function cancelAppLogout() {
  const overlay = document.getElementById('logoutConfirmOverlay');
  if (overlay) {
    overlay.style.display = 'none';
  }
}

async function confirmAppLogout() {
  const overlay = document.getElementById('logoutConfirmOverlay');
  if (overlay) {
    overlay.style.display = 'none';
  }
  try {
    if (window.electronAPI && window.electronAPI.authLogout) {
      await window.electronAPI.authLogout();
    }
  } catch (_) {}

  // Instant state-gated view switch back to login screen!
  setAppAuthState(false);
}

// Trap Escape key to handle modals
window.addEventListener('keydown', (e) => {
  const flOverlay = document.getElementById('firstLoginOverlay');
  if (flOverlay && flOverlay.style.display === 'flex' && e.key === 'Escape') {
    const cancelBtn = document.getElementById('flCancelBtn');
    if (cancelBtn && cancelBtn.style.display !== 'none') {
      e.preventDefault();
      e.stopPropagation();
      closeChangePasswordModal();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  const loOverlay = document.getElementById('logoutConfirmOverlay');
  if (loOverlay && loOverlay.style.display === 'flex' && e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cancelAppLogout();
    return;
  }
}, true);

// ============================================================
// INITIALIZATION
// ============================================================
async function init() {
  attachLoginInputListeners();

  // 1. Check initial authentication status
  let status = null;
  if (window.electronAPI && window.electronAPI.authGetStatus) {
    status = await window.electronAPI.authGetStatus();
  }

  if (status && status.isAuthenticated) {
    if (status.mustChangePassword) {
      _pendingFirstLoginUser = status.user;
      setAppAuthState(false);
      showFirstLoginPasswordModal();
      return;
    }
    setAppAuthState(true, status.user);
    await loadDB();
    fillDDs();
    renderDB();
    _hasLoadedDashboardData = true;
  } else {
    // Unauthenticated: present Login View immediately!
    setAppAuthState(false);
  }
}

init();
