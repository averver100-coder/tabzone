import {
  AlertTriangle,
  ArrowDownCircle,
  BarChart3,
  Building,
  Calendar,
  CheckCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Database,
  FastForward,
  FileText,
  Filter,
  Layers,
  Loader2,
  PenTool,
  RotateCcw,
  Search,
  ShieldCheck,
  Tablet,
  User,
  Users,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect, useRef, useState } from 'react';
import { APP_VERSION } from '../lib/appVersion';
import {
  formatOverdueDuration,
  getRentalOverdueInfo,
} from '../lib/periodSchedule';
import {
  getPartialUnreturnedInfo,
  isActiveOrPartialRental,
  isPartialUnreturnedRental,
  isStrictActiveRental,
  RentalDbInspectionResult,
  uniqueRentals,
} from '../services/rentalService';
import { Approver, CartType, Rental } from '../types';
import { ExtendRentalModal } from './ExtendRentalModal';
import { ReturnConfirmModal } from './ReturnConfirmModal';
import { ScrollToTopButton } from './ScrollToTopButton';
import { isValidSvgSignaturePath, SignaturePreview } from './SignaturePad';
import { WeeklyRentalChart } from './WeeklyRentalChart';

interface RentalListProps {
  rentals: Rental[];
  approvers: Approver[];
  summaryCounts?: {
    activeCount: number;
    returnedCount: number;
    totalCount: number;
  };
  onTabChange?: (tab: 'active' | 'returned' | 'all') => void;
  isLoadingReturned?: boolean;
  isLoadingMoreReturned?: boolean;
  hasMoreReturned?: boolean;
  onLoadMoreReturned?: () => Promise<void> | void;
  onOpenReturnModal?: () => void;
  idleResetSignal?: number;

  onReturn: (
    rental: Rental,
    returnData: { returnApprover: string; returnNotes: string }
  ) => Promise<void>;
  returningId: string | null;
  onCompletePartialReturn?: (rental: Rental) => Promise<void>;
  resolvingPartialId?: string | null;
  onInspectPartialRental?: (rental: Rental) => Promise<RentalDbInspectionResult>;
  onExtend?: (
    rental: Rental,
    extensionData: { period: string; expectedReturnAt: string }
  ) => Promise<void>;
  extendingId?: string | null;
}

export const RentalList: React.FC<RentalListProps> = ({
  rentals,
  approvers,
  summaryCounts,
  onTabChange,
  isLoadingReturned = false,
  isLoadingMoreReturned = false,
  hasMoreReturned = false,
  onLoadMoreReturned,
  onOpenReturnModal,
  idleResetSignal = 0,

  onReturn,
  returningId,
  onCompletePartialReturn,
  resolvingPartialId = null,
  onInspectPartialRental,
  onExtend,
  extendingId = null,
}) => {
  const [activeTab, setActiveTab] = useState<'active' | 'returned' | 'all'>('active');
  const [filterCart, setFilterCart] = useState<'ALL' | '보관함 1' | '보관함 2'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [returnTargetRental, setReturnTargetRental] = useState<Rental | null>(null);
  const [extendTargetRental, setExtendTargetRental] = useState<Rental | null>(null);
  const [viewingSignatureRental, setViewingSignatureRental] = useState<Rental | null>(null);
  const [confirmResolvePartialId, setConfirmResolvePartialId] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [inspectionResults, setInspectionResults] = useState<
    Record<string, RentalDbInspectionResult>
  >({});
  const [isWeeklyChartOpen, setIsWeeklyChartOpen] = useState(false);
  const [recentlyReturnedIds, setRecentlyReturnedIds] = useState<Set<string>>(new Set());
  const [expandedReturnIds, setExpandedReturnIds] = useState<Set<string>>(new Set());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const returnHighlightTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  const uniqueRentalsList = React.useMemo(() => uniqueRentals(rentals), [rentals]);

  const activeCountForClock = uniqueRentalsList.filter((r) => r.status === '대여 중').length;

  // Local browser clock tick (every 60s, ONLY while active rentals exist — 0 Firestore/network calls)
  useEffect(() => {
    if (activeCountForClock === 0) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 60000);
    return () => clearInterval(timer);
  }, [activeCountForClock]);

  // Clean up highlight timers on unmount
  useEffect(() => {
    return () => {
      returnHighlightTimersRef.current.forEach((t) => clearTimeout(t));
      returnHighlightTimersRef.current = [];
    };
  }, []);

  // Close weekly chart or signature viewer modal with Escape key
  useEffect(() => {
    if (!isWeeklyChartOpen && !viewingSignatureRental) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsWeeklyChartOpen(false);
        setViewingSignatureRental(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isWeeklyChartOpen, viewingSignatureRental]);

  // Reset UI filters/tabs purely in memory when returning to idle screensaver (0 Firestore reads)
  useEffect(() => {
    if (idleResetSignal > 0) {
      setActiveTab('active');
      setFilterCart('ALL');
      setSearchQuery('');
      setExpandedReturnIds(new Set());
      setIsWeeklyChartOpen(false);
      setExtendTargetRental(null);
      setViewingSignatureRental(null);
      setConfirmResolvePartialId(null);
    }
  }, [idleResetSignal]);

  const handleSelectTab = (tab: 'active' | 'returned' | 'all') => {
    setActiveTab(tab);
    onTabChange?.(tab);
  };

  const toggleReturnDetails = (id: string) => {
    setExpandedReturnIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleConfirmReturn = async (
    rental: Rental,
    returnData: { returnApprover: string; returnNotes: string }
  ) => {
    await onReturn(rental, returnData);
    setRecentlyReturnedIds((prev) => new Set(prev).add(rental.id));
    setExpandedReturnIds((prev) => new Set(prev).add(rental.id));
    setReturnTargetRental(null);

    // Auto-remove highlight after 12 seconds
    const timerId = setTimeout(() => {
      setRecentlyReturnedIds((prev) => {
        const next = new Set(prev);
        next.delete(rental.id);
        return next;
      });
    }, 12000);
    returnHighlightTimersRef.current.push(timerId);
  };
  const [visibleCount, setVisibleCount] = useState<number>(30);

  // Reset display window when active tab, storage filter, or search query changes
  useEffect(() => {
    setVisibleCount(activeTab === 'active' ? 10 : 30);
  }, [activeTab, filterCart, searchQuery]);

  // 1. Query-matched rentals (Cart + Search Query)
  const queryMatchedRentals = uniqueRentalsList.filter((rental) => {
    // Cart filter
    if (filterCart !== 'ALL') {
      const isCart1 = rental.cartUsed === '보관함 1' || rental.cartUsed === 'A보관함';
      if (filterCart === '보관함 1' && !isCart1) return false;
      if (filterCart === '보관함 2' && isCart1) return false;
    }

    // Search query (teacher, gradeClass, period, rep, approver, returnApprover, returnNotes)
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      const match =
        rental.teacherName.toLowerCase().includes(q) ||
        rental.gradeClass.toLowerCase().includes(q) ||
        rental.period.toLowerCase().includes(q) ||
        rental.studentRep.toLowerCase().includes(q) ||
        rental.approver.toLowerCase().includes(q) ||
        (rental.returnApprover && rental.returnApprover.toLowerCase().includes(q)) ||
        (rental.returnNotes && rental.returnNotes.toLowerCase().includes(q));
      if (!match) return false;
    }

    return true;
  });

  // Helper: Active tab includes both strict active rentals AND unresolved partial-unreturned rentals
  const isActiveOrPartial = (rental: Rental) => isActiveOrPartialRental(rental);

  // Dynamic counts for tab badges based on current search query
  const matchedActiveCount = queryMatchedRentals.filter((r) => isActiveOrPartial(r)).length;
  const matchedReturnedCount = queryMatchedRentals.filter((r) => r.status === '반납 완료').length;
  const matchedTotalCount = queryMatchedRentals.length;

  // 2. Filter by active tab
  const filteredRentals = queryMatchedRentals.filter((rental) => {
    if (activeTab === 'active' && !isActiveOrPartial(rental)) return false;
    if (activeTab === 'returned' && rental.status !== '반납 완료') return false;
    return true;
  });

  const strictActiveRentalsCount = uniqueRentalsList.filter((r) =>
    isStrictActiveRental(r)
  ).length;
  const partialUnreturnedCount = uniqueRentalsList.filter((r) => isPartialUnreturnedRental(r)).length;
  const activeRentalsCount = strictActiveRentalsCount + partialUnreturnedCount;
  const loadedReturnedCount = uniqueRentalsList.filter((r) => r.status === '반납 완료').length;
  const returnedRentalsCount =
    summaryCounts && typeof summaryCounts.returnedCount === 'number'
      ? Math.max(summaryCounts.returnedCount, loadedReturnedCount)
      : loadedReturnedCount;
  const totalRentalsCount =
    summaryCounts && typeof summaryCounts.totalCount === 'number'
      ? Math.max(summaryCounts.totalCount, strictActiveRentalsCount + returnedRentalsCount)
      : strictActiveRentalsCount + returnedRentalsCount;

  const formatCompactDateTime = (isoString?: string | null) => {
    if (!isoString) return '';
    const d = new Date(isoString);
    const m = d.getMonth() + 1;
    const day = d.getDate();
    const h = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${m}.${day} ${h}:${min}`;
  };

  const formatFullDateTime = (isoString?: string | null) => {
    if (!isoString) return '-';
    const d = new Date(isoString);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const h = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${y}.${m}.${day} ${h}:${min}`;
  };

  return (
    <div className="bg-white rounded-2xl shadow-xs border border-slate-200 overflow-hidden md:flex-1 md:min-h-0 flex flex-col">
      {/* List Header & Tabs (Compact Landscape Tablet Optimized) */}
      <div className="px-2.5 sm:px-3 py-2 border-b border-slate-100 flex flex-col md:flex-row md:items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 flex-wrap">
          <h2 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2">
            <span>태블릿 대여 및 반납 현황</span>
            {false && activeRentalsCount > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] sm:text-[11px] font-black border border-rose-200 animate-pulse whitespace-nowrap">
                일과 마감 후 미반납 확인 필요
              </span>
            )}
          </h2>

          <button
            type="button"
            onClick={() => setIsWeeklyChartOpen(true)}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-blue-50 hover:bg-blue-100 active:scale-95 text-blue-700 text-[11px] font-bold border border-blue-200/90 transition cursor-pointer whitespace-nowrap shadow-2xs"
            title="최근 일주일 태블릿 대여 건수 추이 차트 보기"
          >
            <BarChart3 className="w-3.5 h-3.5 shrink-0" />
            <span>주간 추이</span>
          </button>
        </div>

        {/* Tab Switcher (Responsive: never causes horizontal scroll) */}
        <div className="flex flex-wrap items-center gap-1 p-0.5 bg-slate-100/90 rounded-lg border border-slate-200 select-none w-full md:w-auto max-w-full overflow-x-hidden">
          <button
            type="button"
            onClick={() => handleSelectTab('active')}
            className={`min-w-0 flex-1 md:flex-initial h-7 sm:h-7.5 px-2.5 sm:px-3 rounded-md text-xs font-bold transition active:scale-95 cursor-pointer flex items-center justify-center gap-1.5 ${
              activeTab === 'active'
                ? 'bg-blue-600 text-white shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <span className="truncate">대여 중</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold shrink-0 ${
                activeTab === 'active' ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
              }`}
            >
              {searchQuery.trim() ? matchedActiveCount : activeRentalsCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleSelectTab('returned')}
            className={`min-w-0 flex-1 md:flex-initial h-7 sm:h-7.5 px-2.5 sm:px-3 rounded-md text-xs font-bold transition active:scale-95 cursor-pointer flex items-center justify-center gap-1.5 ${
              activeTab === 'returned'
                ? 'bg-slate-800 text-white shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <span className="truncate">반납 완료</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold shrink-0 ${
                activeTab === 'returned' ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
              }`}
            >
              {searchQuery.trim() ? matchedReturnedCount : returnedRentalsCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleSelectTab('all')}
            className={`min-w-0 flex-1 md:flex-initial h-7 sm:h-7.5 px-2.5 sm:px-3 rounded-md text-xs font-bold transition active:scale-95 cursor-pointer flex items-center justify-center ${
              activeTab === 'all'
                ? 'bg-slate-800 text-white shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <span className="truncate">전체 ({searchQuery.trim() ? matchedTotalCount : totalRentalsCount})</span>
          </button>
        </div>
      </div>

      {/* Enhanced Filter and Quick Search Bar */}
      <div className="px-2.5 sm:px-3 py-1.5 sm:py-2 bg-slate-50/90 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-2 text-xs shrink-0">
        {/* Prominent Search Input Box */}
        <div className="relative flex-1 max-w-lg">
          <Search className="w-3.5 h-3.5 text-blue-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder="교사 성명(예: 김교사) 또는 학급(예: 1학년 2반)으로 빠른 검색..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full h-8 pl-8.5 pr-8 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-900 placeholder:text-slate-400 placeholder:font-normal focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 shadow-2xs transition-all"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1 rounded-full hover:bg-slate-100 cursor-pointer"
              title="검색어 초기화"
              aria-label="검색어 초기화"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Right side: Storage Filter Buttons & Search Status Badge */}
        <div className="flex items-center gap-2 flex-wrap select-none shrink-0 justify-between md:justify-end">
          {searchQuery.trim() && (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-[11px] font-bold">
              <span>검색 결과: <strong className="font-black text-blue-600">{matchedTotalCount}</strong>건</span>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="text-blue-500 hover:text-blue-700 ml-1 underline cursor-pointer"
              >
                초기화
              </button>
            </div>
          )}

          {/* Storage filter buttons */}
          <div className="flex flex-wrap items-center gap-1 bg-white p-0.5 rounded-lg border border-slate-200 shadow-2xs max-w-full">
            <span className="text-slate-400 font-bold px-2 text-[11px] flex items-center gap-1 shrink-0">
              <Filter className="w-3 h-3 text-slate-400" />
              보관함
            </span>
            {(['ALL', '보관함 1', '보관함 2'] as const).map((cart) => (
              <button
                key={cart}
                type="button"
                onClick={() => setFilterCart(cart)}
                className={`h-7 px-2.5 rounded-md text-xs font-bold transition active:scale-95 cursor-pointer whitespace-nowrap ${
                  filterCart === cart
                    ? 'bg-blue-600 text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                {cart === 'ALL' ? '전체' : cart}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Smart Helper Banner: Prompt to switch to past returned history if 0 active rentals but returned rentals exist */}
      {searchQuery.trim() && activeTab === 'active' && matchedActiveCount === 0 && matchedReturnedCount > 0 && (
        <div className="px-3.5 py-2 bg-gradient-to-r from-blue-50 via-indigo-50/50 to-white border-b border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs animate-in fade-in shrink-0">
          <div className="flex items-center gap-2 text-blue-900 font-bold">
            <div className="w-5 h-5 rounded-md bg-blue-600 text-white flex items-center justify-center shrink-0">
              <Search className="w-3 h-3" />
            </div>
            <span>
              '{searchQuery}' 관련 현재 대여 중인 내역은 없으나, <strong>과거 반납 완료 이력 {matchedReturnedCount}건</strong>이 있습니다.
            </span>
          </div>
          <button
            type="button"
            onClick={() => handleSelectTab('returned')}
            className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 active:scale-95 text-white font-bold text-xs shadow-xs transition cursor-pointer whitespace-nowrap self-end sm:self-auto"
          >
            과거 반납 이력 보기 ({matchedReturnedCount}건) →
          </button>
        </div>
      )}

      {/* Internal Scrollable Area for Rental Records (keeps desktop/tablet single-viewport) */}
      <div className="relative md:flex-1 md:min-h-0 flex flex-col">
        <div ref={listScrollRef} className="md:flex-1 md:min-h-0 md:overflow-y-auto">
          {/* Rentals List Content - Structured single-row presentation */}
          <div className="divide-y divide-slate-100">
            {isLoadingReturned && activeTab !== 'active' && filteredRentals.length === 0 ? (
              <div className="py-8 px-4 text-center text-slate-500 space-y-2">
                <Loader2 className="w-6 h-6 animate-spin text-blue-600 mx-auto" />
                <p className="text-xs sm:text-sm font-bold text-slate-600">
                  최근 반납 이력 30건을 불러오는 중입니다...
                </p>
              </div>
            ) : filteredRentals.length === 0 ? (
              <div className="py-6 sm:py-8 px-4 text-center text-slate-400 space-y-2">
                <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center mx-auto text-slate-400 shadow-2xs">
                  <Search className="w-5 h-5 stroke-1.5 text-slate-400" />
                </div>
                <div>
                  <p className="text-sm font-bold text-slate-700">
                    {searchQuery.trim()
                      ? `'${searchQuery}'에 대한 검색 결과가 없습니다.`
                      : '표시할 대여 기록이 없습니다.'}
                  </p>
              <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
                {searchQuery.trim()
                  ? '교사 이름이나 학급 명칭(예: 1학년 2반)의 맞춤법을 확인하시거나 필터 조건을 변경해 보세요.'
                  : activeTab === 'active'
                  ? '현재 모든 태블릿이 보관함에 반납되어 있습니다.'
                  : '조건에 맞는 대여 내역을 찾을 수 없습니다.'}
              </p>
            </div>

            {searchQuery.trim() && (
              <div className="flex items-center justify-center gap-2 pt-2">
                {activeTab !== 'all' && matchedTotalCount > 0 && (
                  <button
                    type="button"
                    onClick={() => handleSelectTab('all')}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 active:scale-95 text-white font-bold text-xs shadow-xs transition cursor-pointer"
                  >
                    전체 탭에서 보기 ({matchedTotalCount}건)
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-700 font-bold text-xs border border-slate-200 transition cursor-pointer"
                >
                  검색어 초기화
                </button>
              </div>
            )}
          </div>
        ) : (
          filteredRentals.slice(0, visibleCount).map((rental) => {
            const overdueInfo = getRentalOverdueInfo(rental, nowMs);
            const isOverdue = overdueInfo.isOverdue;
            const partialInfo = getPartialUnreturnedInfo(rental);
            const isPartialUnreturned = partialInfo.isPartialUnreturned;
            const hasSignature = isValidSvgSignaturePath(rental.studentSignature);
            const isCart1 = rental.cartUsed === '보관함 1' || rental.cartUsed === 'A보관함';
            const cartDisplay = isCart1 ? '보관함 1' : '보관함 2';
            const cartNum = isCart1 ? '1' : '2';

            const createdFormatted = formatCompactDateTime(rental.createdAt);
            const returnedFormatted = formatCompactDateTime(rental.returnedAt);

            // Check if return notes indicate unresolved missing device or hardware alert
            const hasReturnNotes = Boolean(rental.returnNotes && rental.returnNotes.trim());
            const isNotesWarning =
              isPartialUnreturned ||
              (hasReturnNotes &&
                ((!partialInfo.isResolvedPartial && rental.returnNotes!.includes('미반납')) ||
                  rental.returnNotes!.includes('분실') ||
                  rental.returnNotes!.includes('파손') ||
                  rental.returnNotes!.includes('불량')));

            const isRecentlyReturned = recentlyReturnedIds.has(rental.id);
            const isReturnExpanded = expandedReturnIds.has(rental.id);
            const isConfirmingPartial = confirmResolvePartialId === rental.id;
            const isResolvingPartial = resolvingPartialId === rental.id;

            return (
              <div
                key={rental.id}
                className={`p-2 sm:p-2.5 transition-all duration-300 flex flex-col gap-2 ${
                  isPartialUnreturned
                    ? 'bg-gradient-to-r from-orange-50/95 via-rose-50/50 to-white border-l-4 border-orange-500 hover:bg-orange-50 text-slate-800'
                    : isRecentlyReturned
                    ? 'bg-gradient-to-r from-emerald-100/90 via-emerald-50/90 to-white border-l-4 border-emerald-500 shadow-md ring-2 ring-emerald-400/80 animate-return-success'
                    : isOverdue
                    ? 'bg-gradient-to-r from-rose-50/90 via-rose-50/40 to-white border-l-4 border-rose-500 hover:bg-rose-50'
                    : rental.status === '대여 중'
                    ? 'hover:bg-slate-50/80 bg-white border-l-4 border-transparent'
                    : isNotesWarning
                    ? 'bg-gradient-to-r from-amber-50/70 via-white to-slate-50/40 border-l-4 border-amber-400 hover:bg-amber-50/90 text-slate-800'
                    : 'bg-gradient-to-r from-emerald-50/40 via-teal-50/20 to-white border-l-4 border-emerald-500/90 hover:bg-emerald-50/60 text-slate-800'
                }`}
              >
                <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-2">
                  {/* Main Single-line Content Stream */}
                  <div className="flex items-center gap-2 flex-1 min-w-0">
                    {/* Cart Avatar with Return Status Badge */}
                    <div className="relative shrink-0 select-none">
                      <div
                        className={`w-7.5 h-7.5 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center font-black text-sm sm:text-base shrink-0 shadow-2xs border ${
                          isCart1
                            ? 'bg-blue-50 text-blue-600 border-blue-200'
                            : 'bg-emerald-50 text-emerald-600 border-emerald-200'
                        }`}
                      >
                        {cartNum}
                      </div>
                      {isPartialUnreturned ? (
                        <div
                          className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-orange-600 text-white flex items-center justify-center ring-1.5 ring-white shadow-2xs"
                          title="부분 미반납 확인 필요"
                        >
                          <AlertTriangle className="w-2.5 h-2.5 stroke-[2.8]" />
                        </div>
                      ) : (
                        rental.status === '반납 완료' && (
                          <div className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-emerald-600 text-white flex items-center justify-center ring-1.5 ring-white shadow-2xs">
                            <Check className="w-2.5 h-2.5 stroke-[3]" />
                          </div>
                        )
                      )}
                    </div>

                    {/* Information Row: Fully unified with whitespace-nowrap on all elements */}
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 min-w-0 flex-1 text-xs sm:text-sm">
                      {/* Teacher & Class & Cart info */}
                      <span className="font-bold text-slate-800 text-xs sm:text-sm whitespace-nowrap">
                        {rental.teacherName ? rental.teacherName.replace(/\s*\(.*\)/, '') : ''} 선생님
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-800 text-xs font-bold border border-slate-200 whitespace-nowrap">
                        {rental.gradeClass}
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 text-xs font-bold border border-blue-200 whitespace-nowrap">
                        {rental.period ? rental.period.replace(/\s*\(.*\)/, '') : ''}
                      </span>
                      <span
                        className={`px-2.5 py-0.5 rounded-md text-xs font-bold border whitespace-nowrap ${
                          isCart1
                            ? 'bg-blue-50 text-blue-700 border-blue-200'
                            : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        }`}
                      >
                        {cartDisplay} · {rental.quantity}대
                      </span>

                      {/* Date and Time (Guaranteed non-clipped font-mono) */}
                      <div className="flex items-center gap-1.5 text-xs font-mono font-bold text-slate-600 shrink-0 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 border border-slate-200">
                          <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span>대여 {createdFormatted}</span>
                        </span>
                        {rental.status === '대여 중' && overdueInfo.expectedHHMM && (
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-bold ${
                              isOverdue
                                ? 'bg-rose-100 text-rose-800 border-rose-300 shadow-2xs'
                                : 'bg-indigo-50 text-indigo-700 border-indigo-200'
                            }`}
                            title={
                              isOverdue
                                ? `예정 반납 시각(${overdueInfo.expectedHHMM})보다 ${formatOverdueDuration(
                                    overdueInfo.overdueMinutes
                                  )} 경과됨`
                                : `예정 반납 시각: ${overdueInfo.expectedHHMM}`
                            }
                          >
                            {isOverdue ? (
                              <AlertTriangle className="w-3 h-3 text-rose-600 shrink-0" />
                            ) : (
                              <Clock className="w-3 h-3 text-indigo-500 shrink-0" />
                            )}
                            <span>예정 {overdueInfo.expectedHHMM}</span>
                          </span>
                        )}
                        {rental.status === '반납 완료' && returnedFormatted && (
                          isPartialUnreturned ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-orange-100/95 text-orange-900 border border-orange-300 font-bold shadow-2xs">
                              <AlertTriangle className="w-3.5 h-3.5 text-orange-600 shrink-0" />
                              <span>부분반납 · {returnedFormatted}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50/90 text-emerald-800 border border-emerald-200 font-bold shadow-2xs">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span>반납완료 · {returnedFormatted}</span>
                            </span>
                          )
                        )}
                      </div>

                      {/* Approvers & Student Rep */}
                      <div className="flex items-center gap-1.5 text-xs font-bold shrink-0 whitespace-nowrap">
                        {rental.studentRep && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200">
                            <User className="w-3 h-3 text-slate-400 shrink-0" />
                            <span>수령: {rental.studentRep}</span>
                          </span>
                        )}
                        {hasSignature && (
                          <button
                            type="button"
                            onClick={() => setViewingSignatureRental(rental)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-50 hover:bg-indigo-100 active:scale-95 text-indigo-700 border border-indigo-200 transition cursor-pointer"
                            title={`${rental.studentRep} 수령 서명 보기`}
                          >
                            <PenTool className="w-3 h-3 shrink-0" />
                            <span>서명</span>
                          </button>
                        )}
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-purple-50 text-purple-800 border border-purple-200">
                          <ShieldCheck className="w-3 h-3 text-purple-600 shrink-0" />
                          <span>대여승인: {rental.approver}</span>
                        </span>
                      </div>

                      {/* Return Notes Badge if any */}
                      {hasReturnNotes && (
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-xs font-bold border whitespace-nowrap ${
                            isPartialUnreturned
                              ? 'bg-orange-100 text-orange-950 border-orange-300 shadow-2xs'
                              : isNotesWarning
                              ? 'bg-amber-100 text-amber-950 border-amber-300'
                              : 'bg-slate-100 text-slate-800 border-slate-200'
                          }`}
                        >
                          {isPartialUnreturned ? (
                            <AlertTriangle className="w-3.5 h-3.5 text-orange-600 shrink-0" />
                          ) : isNotesWarning ? (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          ) : (
                            <FileText className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                          )}
                          <span>비고: {rental.returnNotes}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Right: Status Pill & Action Button */}
                  <div className="flex items-center justify-end gap-1.5 sm:gap-2 shrink-0 pt-1.5 xl:pt-0 border-t xl:border-t-0 border-slate-100 whitespace-nowrap">
                    {rental.status === '대여 중' ? (
                      <>
                        {isOverdue && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-600 text-white text-[11px] font-black shadow-2xs">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>지연 +{formatOverdueDuration(overdueInfo.overdueMinutes)}</span>
                          </span>
                        )}
                        <span className="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-xs font-bold border border-amber-300 shadow-2xs">
                          대여 중 ({rental.quantity}대)
                        </span>
                        {onExtend && (
                          <button
                            type="button"
                            disabled={extendingId === rental.id || returningId === rental.id}
                            onClick={() => setExtendTargetRental(rental)}
                            className="h-8.5 sm:h-9 px-2.5 sm:px-3 rounded-xl bg-indigo-50 hover:bg-indigo-100 active:scale-95 disabled:opacity-50 text-indigo-700 border border-indigo-200 text-xs font-bold shadow-2xs flex items-center gap-1 transition cursor-pointer"
                            title="기존 정보 그대로 다음 교시/추가 시간 연강 연장"
                          >
                            {extendingId === rental.id ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>연장 중...</span>
                              </>
                            ) : (
                              <>
                                <FastForward className="w-3.5 h-3.5" />
                                <span>연장</span>
                              </>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={returningId === rental.id || extendingId === rental.id}
                          onClick={() => {
                            onOpenReturnModal?.();
                            setReturnTargetRental(rental);
                          }}
                          className="h-8.5 sm:h-9 px-3.5 sm:px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-95 disabled:bg-slate-300 text-white text-xs font-bold shadow-xs shadow-emerald-600/20 flex items-center gap-1.5 transition cursor-pointer"
                        >
                          {returningId === rental.id ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>반납 중...</span>
                            </>
                          ) : (
                            <>
                              <RotateCcw className="w-3.5 h-3.5 stroke-[2.5]" />
                              <span>반납 확인</span>
                            </>
                          )}
                        </button>
                      </>
                    ) : isPartialUnreturned ? (
                      <div className="flex items-center flex-wrap justify-end gap-1.5">
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-gradient-to-r from-orange-600 to-rose-600 text-white text-xs font-black shadow-2xs">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            부분 미반납
                            {partialInfo.unreturnedCount && partialInfo.unreturnedCount > 0
                              ? ` (잔여 ${partialInfo.unreturnedCount}대)`
                              : ''}
                          </span>
                        </span>

                        <button
                          type="button"
                          onClick={() => toggleReturnDetails(rental.id)}
                          aria-expanded={isReturnExpanded}
                          className={`h-8 px-2 rounded-lg border text-xs font-bold flex items-center gap-1 transition-all active:scale-95 cursor-pointer select-none ${
                            isReturnExpanded
                              ? 'bg-orange-100 text-orange-950 border-orange-400 shadow-2xs'
                              : 'bg-orange-50/80 hover:bg-orange-100 text-orange-900 border-orange-200 shadow-2xs'
                          }`}
                        >
                          <span>상세</span>
                          <ChevronDown
                            className={`w-3.5 h-3.5 text-orange-700 transition-transform duration-300 ${
                              isReturnExpanded ? 'rotate-180' : ''
                            }`}
                          />
                        </button>

                        {onInspectPartialRental && (
                          <button
                            type="button"
                            disabled={inspectingId === rental.id}
                            onClick={async () => {
                              setInspectingId(rental.id);
                              try {
                                const res = await onInspectPartialRental(rental);
                                setInspectionResults((prev) => ({
                                  ...prev,
                                  [rental.id]: res,
                                }));
                              } finally {
                                setInspectingId(null);
                              }
                            }}
                            className="h-8 px-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 active:scale-95 disabled:opacity-50 text-slate-700 text-xs font-bold flex items-center gap-1 shadow-2xs transition cursor-pointer"
                            title="Firestore 서버 원본 문서의 현재 필드를 실시간 조회하여 부분 미반납 원인을 확인합니다"
                          >
                            {inspectingId === rental.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                            ) : (
                              <Database className="w-3.5 h-3.5 text-slate-500" />
                            )}
                            <span>DB확인</span>
                          </button>
                        )}

                        {onCompletePartialReturn && (
                          isConfirmingPartial ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={isResolvingPartial}
                                onClick={async () => {
                                  await onCompletePartialReturn(rental);
                                  setConfirmResolvePartialId(null);
                                }}
                                className="h-8.5 sm:h-9 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-95 disabled:bg-slate-300 text-white text-xs font-black shadow-xs flex items-center gap-1 transition cursor-pointer"
                              >
                                {isResolvingPartial ? (
                                  <>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    <span>처리 중...</span>
                                  </>
                                ) : (
                                  <>
                                    <CheckCircle2 className="w-3.5 h-3.5 stroke-[2.5]" />
                                    <span>전량 회수 확정</span>
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                disabled={isResolvingPartial}
                                onClick={() => setConfirmResolvePartialId(null)}
                                className="h-8.5 sm:h-9 px-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 text-xs font-bold transition cursor-pointer"
                              >
                                취소
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isResolvingPartial}
                              onClick={() => setConfirmResolvePartialId(rental.id)}
                              className="h-8.5 sm:h-9 px-3 sm:px-3.5 rounded-xl bg-orange-600 hover:bg-orange-500 active:scale-95 disabled:bg-slate-300 text-white text-xs font-black shadow-xs shadow-orange-600/25 flex items-center gap-1.5 transition cursor-pointer"
                              title="남은 미반납 태블릿 회수 확인 후 전량 반납 완료 처리"
                            >
                              {isResolvingPartial ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>처리 중...</span>
                                </>
                              ) : (
                                <>
                                  <CheckCircle2 className="w-3.5 h-3.5 stroke-[2.5]" />
                                  <span>잔여 반납 완료</span>
                                </>
                              )}
                            </button>
                          )
                        )}
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => toggleReturnDetails(rental.id)}
                          aria-expanded={isReturnExpanded}
                          className={`h-8 px-2.5 rounded-lg border text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer select-none ${
                            isReturnExpanded
                              ? 'bg-emerald-100/90 text-emerald-900 border-emerald-400 ring-1 ring-emerald-200 shadow-2xs'
                              : 'bg-emerald-50/60 hover:bg-emerald-100/70 text-emerald-800 border-emerald-200/90 shadow-2xs'
                          }`}
                        >
                          <CheckCircle className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>반납 상세 정보</span>
                          <ChevronDown
                            className={`w-3.5 h-3.5 text-emerald-700 transition-transform duration-300 ${
                              isReturnExpanded ? 'rotate-180' : ''
                            }`}
                          />
                        </button>
                        <span
                          className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold transition-all duration-300 ${
                            isRecentlyReturned
                              ? 'bg-emerald-100 text-emerald-900 border border-emerald-400 ring-2 ring-emerald-300/70 shadow-sm scale-105'
                              : 'bg-emerald-50 text-emerald-800 border border-emerald-200 shadow-2xs'
                          }`}
                        >
                          <span className="w-4 h-4 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                            <Check className="w-2.5 h-2.5 stroke-[3]" />
                          </span>
                          <span>반납 완료</span>
                          {isRecentlyReturned && (
                            <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-emerald-600 text-[10px] font-black text-white">
                              방금 반납됨
                            </span>
                          )}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* On-demand live Firestore DB Field Inspection Readout */}
                {inspectionResults[rental.id] && (
                  <div className="mt-1 ml-0 sm:ml-10 px-3.5 py-2.5 rounded-xl bg-slate-900 text-slate-100 border border-slate-700 text-xs space-y-1.5 shadow-sm">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-bold text-sky-300">
                        <Database className="w-3.5 h-3.5 shrink-0" />
                        <span>Firestore 실시간 문서 조회 결과</span>
                        <span className="font-mono text-[11px] text-slate-400">
                          (docId: {inspectionResults[rental.id].docId} · 앱버전: {APP_VERSION})
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setInspectionResults((prev) => {
                            const next = { ...prev };
                            delete next[rental.id];
                            return next;
                          })
                        }
                        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
                        aria-label="DB 조회 결과 닫기"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className="text-amber-300 font-semibold leading-snug">
                      판정 원인: {inspectionResults[rental.id].diagnosis}
                    </p>
                    {inspectionResults[rental.id].serverFields && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-3 gap-y-1 font-mono text-[11px] bg-slate-950/70 rounded-lg p-2 border border-slate-800">
                        <div>
                          <span className="text-slate-400">status: </span>
                          <span className="text-emerald-300">
                            {String(inspectionResults[rental.id].serverFields!.status)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">unreturnedQuantity: </span>
                          <span className="text-amber-200">
                            {String(inspectionResults[rental.id].serverFields!.unreturnedQuantity)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">partialReturnResolved: </span>
                          <span className="text-amber-200">
                            {String(
                              inspectionResults[rental.id].serverFields!.partialReturnResolved
                            )}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">remainingCount: </span>
                          <span className="text-slate-200">
                            {String(inspectionResults[rental.id].serverFields!.remainingCount)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">partialReturn: </span>
                          <span className="text-slate-200">
                            {String(inspectionResults[rental.id].serverFields!.partialReturn)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">partialReturnResolvedAt: </span>
                          <span className="text-slate-200">
                            {String(
                              inspectionResults[rental.id].serverFields!.partialReturnResolvedAt
                            )}
                          </span>
                        </div>
                        <div className="sm:col-span-2 lg:col-span-3 truncate">
                          <span className="text-slate-400">returnNotes: </span>
                          <span className="text-rose-200">
                            {String(inspectionResults[rental.id].serverFields!.returnNotes)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Expandable Return Details Accordion Panel with Smooth Height Animation */}
                <AnimatePresence initial={false}>
                  {rental.status === '반납 완료' && isReturnExpanded && (
                    <motion.div
                      key={`return-details-${rental.id}`}
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                      className="overflow-hidden"
                    >
                      <div className="mt-1 ml-0 sm:ml-10 px-3.5 py-2.5 rounded-xl bg-emerald-50/75 border border-emerald-200/90 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-emerald-950 shadow-2xs">
                        <div className="flex items-center gap-1.5 font-bold">
                          <span className="w-5 h-5 rounded-md bg-emerald-100 border border-emerald-200 flex items-center justify-center shrink-0">
                            <Clock className="w-3 h-3 text-emerald-700" />
                          </span>
                          <span className="text-emerald-700">반납 시간:</span>
                          <span className="font-mono font-extrabold text-emerald-950 bg-white px-2 py-0.5 rounded-md border border-emerald-200/80">
                            {formatFullDateTime(rental.returnedAt)}
                          </span>
                        </div>
                        <span className="text-emerald-300 hidden sm:inline">|</span>
                        <div className="flex items-center gap-1.5 font-bold">
                          <span className="w-5 h-5 rounded-md bg-emerald-100 border border-emerald-200 flex items-center justify-center shrink-0">
                            <ShieldCheck className="w-3 h-3 text-emerald-700" />
                          </span>
                          <span className="text-emerald-700">반납 승인자:</span>
                          <span className="px-2 py-0.5 rounded-md bg-white border border-emerald-200 font-extrabold text-emerald-900">
                            {rental.returnApprover || rental.approver}
                          </span>
                        </div>
                        {hasReturnNotes && (
                          <>
                            <span className="text-emerald-300 hidden sm:inline">|</span>
                            <div className="flex items-center gap-1.5 font-bold">
                              <FileText className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span className="text-emerald-700">특이사항:</span>
                              <span className="text-slate-800">{rental.returnNotes}</span>
                            </div>
                          </>
                        )}
                        {partialInfo.isResolvedPartial && rental.partialReturnResolvedAt && (
                          <>
                            <span className="text-emerald-300 hidden sm:inline">|</span>
                            <div className="flex items-center gap-1.5 font-bold">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span className="text-emerald-700">잔여 회수 완료:</span>
                              <span className="font-mono font-extrabold text-emerald-950 bg-white px-2 py-0.5 rounded-md border border-emerald-200/80">
                                {formatFullDateTime(rental.partialReturnResolvedAt)}
                              </span>
                              {rental.partialReturnResolvedBy && (
                                <span className="text-emerald-800">
                                  ({rental.partialReturnResolvedBy})
                                </span>
                              )}
                            </div>
                          </>
                        )}
                        {hasSignature && (
                          <>
                            <span className="text-emerald-300 hidden sm:inline">|</span>
                            <div className="flex items-center gap-2 font-bold">
                              <span className="text-emerald-700 inline-flex items-center gap-1">
                                <PenTool className="w-3 h-3 text-emerald-600 shrink-0" />
                                <span>수령 서명:</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => setViewingSignatureRental(rental)}
                                className="cursor-pointer rounded-lg overflow-hidden hover:ring-2 hover:ring-indigo-300 transition"
                                title="서명 크게 보기"
                              >
                                <SignaturePreview
                                  signature={rental.studentSignature}
                                  className="w-24 h-8"
                                />
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            );
          })
        )}
      </div>

          {/* [더 보기] Button: reveals local items or fetches next 30 returned records from Firestore */}
          {(visibleCount < filteredRentals.length ||
            ((activeTab === 'returned' || activeTab === 'all') && hasMoreReturned && Boolean(onLoadMoreReturned))) && (
            <div className="p-2.5 text-center border-t border-slate-100 bg-slate-50/50">
              <button
                type="button"
                disabled={isLoadingMoreReturned}
                onClick={async () => {
                  if (visibleCount < filteredRentals.length) {
                    setVisibleCount((prev) => prev + 30);
                    return;
                  }
                  if (onLoadMoreReturned) {
                    await onLoadMoreReturned();
                    setVisibleCount((prev) => prev + 30);
                  }
                }}
                className="px-5 py-1.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold text-xs hover:bg-slate-100 active:scale-95 transition shadow-2xs flex items-center gap-1.5 mx-auto cursor-pointer disabled:opacity-60"
              >
                {isLoadingMoreReturned ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                    <span>과거 이력 30건 추가 로딩 중...</span>
                  </>
                ) : visibleCount < filteredRentals.length ? (
                  <>
                    <span>
                      [더 보기] 대여 내역 추가 보기 ({Math.min(visibleCount, filteredRentals.length)} / {filteredRentals.length})
                    </span>
                    <ChevronDown className="w-3.5 h-3.5" />
                  </>
                ) : (
                  <>
                    <span>
                      [더 보기] 과거 반납 이력 30건 더 불러오기 (현재 {loadedReturnedCount}건 / 전체 {returnedRentalsCount}건)
                    </span>
                    <ChevronDown className="w-3.5 h-3.5" />
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        {/* Floating scroll-to-top button for internal list scrolling */}
        <ScrollToTopButton
          containerRef={listScrollRef}
          watchKey={`${activeTab}-${filterCart}-${filteredRentals.length}-${visibleCount}`}
          hidden={
            Boolean(returnTargetRental) ||
            Boolean(extendTargetRental) ||
            Boolean(viewingSignatureRental) ||
            isWeeklyChartOpen
          }
        />
      </div>

      {/* Weekly Rental Trend Bar Chart Modal (separated from main screen vertical flow) */}
      {isWeeklyChartOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => setIsWeeklyChartOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="최근 일주일 태블릿 대여 건수 추이"
        >
          <div
            className="w-full max-w-2xl bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/80 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center shrink-0">
                  <BarChart3 className="w-4 h-4" />
                </div>
                <h3 className="text-sm font-black text-slate-900">
                  최근 일주일 태블릿 대여 건수 추이
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsWeeklyChartOpen(false)}
                className="w-8 h-8 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition cursor-pointer"
                title="닫기"
                aria-label="닫기"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4">
              <WeeklyRentalChart rentals={rentals} />
            </div>
          </div>
        </div>
      )}

      {/* Lightweight Student Signature Viewer Modal (0 Firestore reads) */}
      {viewingSignatureRental && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => setViewingSignatureRental(null)}
          role="dialog"
          aria-modal="true"
          aria-label="수령 학생 대표 서명 확인"
        >
          <div
            className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center shrink-0">
                  <PenTool className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-slate-900">수령 대표자 확인 서명</h3>
                  <p className="text-[11px] text-slate-500 font-medium">
                    {viewingSignatureRental.gradeClass} · 수령학생: {viewingSignatureRental.studentRep}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setViewingSignatureRental(null)}
                className="w-8 h-8 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition cursor-pointer"
                aria-label="닫기"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 bg-slate-50/40">
              <SignaturePreview
                signature={viewingSignatureRental.studentSignature}
                className="w-full h-32 shadow-inner"
              />
              <div className="flex items-center justify-between text-xs text-slate-600 font-semibold px-1">
                <span>
                  {viewingSignatureRental.teacherName} 선생님 ({viewingSignatureRental.period})
                </span>
                <span className="font-mono text-slate-500">
                  {formatFullDateTime(viewingSignatureRental.createdAt)}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* One-Click Consecutive Class Extension Modal */}
      {onExtend && (
        <ExtendRentalModal
          isOpen={Boolean(extendTargetRental)}
          rental={extendTargetRental}
          onClose={() => setExtendTargetRental(null)}
          onConfirm={onExtend}
          isSubmitting={Boolean(extendingId && extendTargetRental?.id === extendingId)}
        />
      )}

      {/* Return Confirmation Modal */}
      <ReturnConfirmModal
        isOpen={Boolean(returnTargetRental)}
        rental={returnTargetRental}
        approvers={approvers}
        onClose={() => setReturnTargetRental(null)}
        onConfirm={handleConfirmReturn}
        isSubmitting={Boolean(returningId && returnTargetRental?.id === returningId)}
      />
    </div>
  );
};
