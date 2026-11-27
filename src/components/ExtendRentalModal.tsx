import {
  AlertCircle,
  Check,
  Clock,
  FastForward,
  Loader2,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';
import {
  addMinutesToTime,
  buildExpectedReturnIso,
  formatTimeHHMM,
  getExpectedReturnMs,
  getQuickPeriodExtensions,
} from '../lib/periodSchedule';
import { Rental } from '../types';

interface ExtendRentalModalProps {
  isOpen: boolean;
  rental: Rental | null;
  onClose: () => void;
  onConfirm: (
    rental: Rental,
    extensionData: { period: string; expectedReturnAt: string }
  ) => Promise<void>;
  isSubmitting: boolean;
}

export const ExtendRentalModal: React.FC<ExtendRentalModalProps> = ({
  isOpen,
  rental,
  onClose,
  onConfirm,
  isSubmitting,
}) => {
  const [selectedPeriod, setSelectedPeriod] = useState<string>('');
  const [selectedTimeHHMM, setSelectedTimeHHMM] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const quickPeriodOptions = useMemo(
    () => (rental ? getQuickPeriodExtensions(rental) : []),
    [rental]
  );

  // Initialize default extension to the very next consecutive period (1-click ready!)
  useEffect(() => {
    if (isOpen && rental) {
      setErrorMsg(null);
      if (quickPeriodOptions.length > 0) {
        setSelectedPeriod(quickPeriodOptions[0].nextPeriodLabel);
        setSelectedTimeHHMM(quickPeriodOptions[0].endHHMM);
      } else {
        const currentExpectedMs = getExpectedReturnMs(rental);
        const plus50 = addMinutesToTime(
          currentExpectedMs ? new Date(currentExpectedMs) : new Date(),
          50
        );
        const basePeriod = rental.period.replace(/\s*\(연장\)/g, '').trim();
        setSelectedPeriod(`${basePeriod} (연장)`);
        setSelectedTimeHHMM(plus50.hhmm);
      }
    }
  }, [isOpen, rental, quickPeriodOptions]);

  // Escape key close
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen || !rental) return null;

  const isCart1 = rental.cartUsed === '보관함 1' || rental.cartUsed === 'A보관함';
  const cartLabel = isCart1 ? '보관함 1' : '보관함 2';
  const currentExpectedMs = getExpectedReturnMs(rental);
  const currentExpectedHHMM = currentExpectedMs
    ? formatTimeHHMM(new Date(currentExpectedMs).toISOString())
    : '';

  const handleQuickAddMinutes = (minutes: number) => {
    setErrorMsg(null);
    const baseDate = currentExpectedMs ? new Date(currentExpectedMs) : new Date();
    const next = addMinutesToTime(baseDate, minutes);
    const cleanPeriod = rental.period.replace(/\s*\(연장\)/g, '').trim();
    setSelectedPeriod(`${cleanPeriod} (+${minutes}분)`);
    setSelectedTimeHHMM(next.hhmm);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!selectedTimeHHMM) {
      setErrorMsg('연장할 예정 반납 시각을 선택해 주세요.');
      return;
    }

    const baseDate = rental.createdAt ? new Date(rental.createdAt) : new Date();
    const safeBaseDate = Number.isNaN(baseDate.getTime()) ? new Date() : baseDate;
    // Use today's date if rental was created on an earlier day so the extended time is meaningful
    const today = new Date();
    const targetBase =
      safeBaseDate.toDateString() === today.toDateString() ? safeBaseDate : today;
    const expectedIso = buildExpectedReturnIso(selectedTimeHHMM, targetBase);

    if (!expectedIso) {
      setErrorMsg('올바른 시간 형식(HH:MM)을 입력해 주세요.');
      return;
    }

    try {
      await onConfirm(rental, {
        period: selectedPeriod.trim() || rental.period,
        expectedReturnAt: expectedIso,
      });
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || '연장 처리 중 오류가 발생했습니다.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/50 modal-backdrop-gpu animate-in fade-in duration-150"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="대여 연강 연장"
    >
      <div
        className="w-full max-w-lg bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
              <FastForward className="w-4.5 h-4.5 text-indigo-100" />
            </div>
            <div>
              <h3 className="text-base font-black tracking-tight">원클릭 연강 · 시간 연장</h3>
              <p className="text-[11px] text-indigo-100 font-medium">
                기존 대여 정보 그대로 다음 교시 또는 추가 시간만 빠르게 연장합니다.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="w-8.5 h-8.5 rounded-xl text-white/80 hover:text-white hover:bg-white/15 flex items-center justify-center transition cursor-pointer"
            aria-label="닫기"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {/* Existing Rental Summary (preserved verbatim) */}
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap text-sm font-black text-slate-900">
                <span className="text-blue-900">{rental.teacherName} 선생님</span>
                <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-xs text-slate-700">
                  {rental.gradeClass}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-blue-50 border border-blue-200 text-xs text-blue-700">
                  {rental.period}
                </span>
              </div>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[11px] font-black border shrink-0 ${
                  isCart1
                    ? 'bg-blue-100 text-blue-800 border-blue-200'
                    : 'bg-emerald-100 text-emerald-800 border-emerald-200'
                }`}
              >
                {cartLabel} · {rental.quantity}대
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 flex-wrap text-xs text-slate-600 pt-1 border-t border-slate-200/70">
              <span className="inline-flex items-center gap-1 font-semibold">
                <Users className="w-3.5 h-3.5 text-slate-400" />
                수령: <strong className="text-slate-800">{rental.studentRep}</strong>
              </span>
              <span className="inline-flex items-center gap-1 font-semibold">
                <ShieldCheck className="w-3.5 h-3.5 text-purple-500" />
                승인: <strong className="text-slate-800">{rental.approver}</strong>
              </span>
              {currentExpectedHHMM && (
                <span className="inline-flex items-center gap-1 font-mono font-bold text-indigo-700">
                  <Clock className="w-3.5 h-3.5" />
                  현재 예정 {currentExpectedHHMM}
                </span>
              )}
            </div>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Quick Consecutive Period Buttons */}
          {quickPeriodOptions.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-xs font-black text-slate-700 flex items-center gap-1.5">
                <FastForward className="w-3.5 h-3.5 text-indigo-600" />
                <span>다음 교시 연강 (원클릭)</span>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {quickPeriodOptions.map((opt) => {
                  const isActive =
                    selectedTimeHHMM === opt.endHHMM &&
                    selectedPeriod === opt.nextPeriodLabel;
                  return (
                    <button
                      key={opt.targetPeriod}
                      type="button"
                      onClick={() => {
                        setErrorMsg(null);
                        setSelectedPeriod(opt.nextPeriodLabel);
                        setSelectedTimeHHMM(opt.endHHMM);
                      }}
                      className={`px-3 py-2.5 rounded-xl border text-xs font-bold transition active:scale-95 cursor-pointer flex flex-col items-center justify-center gap-0.5 ${
                        isActive
                          ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm ring-2 ring-indigo-200'
                          : 'bg-white hover:bg-indigo-50 text-slate-800 border-slate-200 hover:border-indigo-300'
                      }`}
                    >
                      <span className="font-black">{opt.nextPeriodLabel}</span>
                      <span
                        className={`text-[11px] font-mono ${
                          isActive ? 'text-indigo-100' : 'text-slate-500'
                        }`}
                      >
                        {opt.endHHMM} 반납
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Quick Time Increment Chips */}
          <div className="space-y-1.5">
            <label className="text-xs font-black text-slate-700 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-blue-600" />
              <span>추가 시간 빠른 선택</span>
            </label>
            <div className="grid grid-cols-3 gap-2">
              {[
                { mins: 30, label: '+30분' },
                { mins: 50, label: '+50분 (1교시)' },
                { mins: 60, label: '+1시간' },
              ].map((preset) => (
                <button
                  key={preset.mins}
                  type="button"
                  onClick={() => handleQuickAddMinutes(preset.mins)}
                  className="h-9 px-2.5 rounded-xl bg-slate-100 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-300 active:scale-95 text-slate-700 border border-slate-200 text-xs font-bold transition cursor-pointer"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {/* Fine-tune Period Label & Expected Return Time */}
          <div className="grid grid-cols-2 gap-3 pt-1 border-t border-slate-100">
            <div className="space-y-1">
              <label className="text-[11px] font-bold text-slate-600">변경 교시 표기</label>
              <input
                type="text"
                value={selectedPeriod}
                maxLength={50}
                onChange={(e) => setSelectedPeriod(e.target.value)}
                className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-xs sm:text-sm font-bold text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-bold text-slate-600">
                연장 예정 반납 시각
              </label>
              <input
                type="time"
                value={selectedTimeHHMM}
                onChange={(e) => setSelectedTimeHHMM(e.target.value)}
                className="w-full h-10 px-3 rounded-xl border border-indigo-400 bg-indigo-50/40 text-xs sm:text-sm font-mono font-black text-indigo-950 focus:outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100"
              />
            </div>
          </div>

          {/* Footer Buttons */}
          <div className="pt-2 flex items-center justify-end gap-2.5 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="h-10 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-700 font-bold text-xs sm:text-sm transition cursor-pointer"
            >
              취소
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="h-10 px-5 rounded-xl bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-700 hover:to-blue-700 active:scale-95 text-white font-black text-xs sm:text-sm shadow-md shadow-indigo-600/25 flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>연장 저장 중...</span>
                </>
              ) : (
                <>
                  <Check className="w-4 h-4 stroke-[3]" />
                  <span>연장 확정 ({selectedTimeHHMM || '시각 선택'})</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
