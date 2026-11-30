import {
  AlertTriangle,
  ArrowRight,
  Battery,
  BatteryCharging,
  PlugZap,
  Sparkles,
  Tablet,
  ZapOff,
} from 'lucide-react';
import React from 'react';
import { useBatteryStatus } from '../hooks/useBatteryStatus';
import { CartCapacity, CartType } from '../types';

interface DashboardStatusProps {
  cartA: CartCapacity;
  cartB: CartCapacity;
  totalAvailable: number;
  recommendedCart: CartType;
  activeRentalsCount: number;
  partialUnreturnedCount?: number;
  partialUnreturnedTablets?: number;
  cartAPartialCount?: number;
  cartAPartialTablets?: number;
  cartBPartialCount?: number;
  cartBPartialTablets?: number;
  onOpenRentalModal: () => void;
}

export const DashboardStatus: React.FC<DashboardStatusProps> = ({
  cartA,
  cartB,
  totalAvailable,
  recommendedCart,
  activeRentalsCount,
  partialUnreturnedCount = 0,
  partialUnreturnedTablets = 0,
  cartAPartialCount = 0,
  cartAPartialTablets = 0,
  cartBPartialCount = 0,
  cartBPartialTablets = 0,
  onOpenRentalModal,
}) => {
  const percentA = Math.round((cartA.available / cartA.total) * 100);
  const percentB = Math.round((cartB.available / cartB.total) * 100);
  const battery = useBatteryStatus();

  return (
    <div className="space-y-2 shrink-0">
      {/* Smart Plug Power & Device Battery Status Indicator */}
      <div
        className={`px-3 py-1.5 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 shadow-2xs select-none transition-colors ${
          battery.charging
            ? 'bg-gradient-to-r from-emerald-50 via-teal-50/40 to-white border-emerald-200/90 text-emerald-900'
            : 'bg-gradient-to-r from-rose-50 via-amber-50/40 to-white border-rose-200/90 text-rose-900'
        }`}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <div
            className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${
              battery.charging
                ? 'bg-emerald-500 text-white shadow-xs shadow-emerald-500/30'
                : 'bg-rose-500 text-white shadow-xs shadow-rose-500/30'
            }`}
          >
            {battery.charging ? (
              <PlugZap className="w-3.5 h-3.5 animate-pulse" />
            ) : (
              <ZapOff className="w-3.5 h-3.5" />
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap text-xs">
            <span className="font-extrabold text-slate-800">스마트플러그:</span>
            <span
              className={`font-black px-2 py-0.5 rounded-md inline-flex items-center gap-1.5 border text-[11px] ${
                battery.charging
                  ? 'bg-emerald-100/90 text-emerald-800 border-emerald-300'
                  : 'bg-rose-100/90 text-rose-800 border-rose-300'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  battery.charging ? 'bg-emerald-500 animate-ping' : 'bg-rose-500'
                }`}
              />
              {battery.charging ? '전원 공급 중 (충전 중)' : '전원 차단됨 (방전 중)'}
            </span>
            <span className="text-slate-300 font-bold hidden sm:inline">|</span>
            <span className="inline-flex items-center gap-1 font-bold text-slate-700 text-xs">
              {battery.charging ? (
                <BatteryCharging className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Battery className="w-3.5 h-3.5 text-rose-600" />
              )}
              <span>기기 배터리 {battery.level}%</span>
            </span>
          </div>
        </div>

        <div className="text-[11px] font-semibold flex items-center gap-1.5 self-end sm:self-auto">
          {battery.charging ? (
            <span className="text-emerald-700 bg-white/90 px-2 py-0.5 rounded-full border border-emerald-200 shadow-2xs">
              ⚡ 화면 켜짐 유지(Wake Lock) 가동 중
            </span>
          ) : (
            <span className="text-rose-700 bg-white/90 px-2 py-0.5 rounded-full border border-rose-200 shadow-2xs">
              ⏳ 화면 유지 해제 (기기 설정 시간 후 자동 절전)
            </span>
          )}
        </div>
      </div>

      {/* Main Storage Status Cards Grid (Compact 3-column optimization) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 sm:gap-2.5">
        {/* Cart 1 Card */}
        <div
          onClick={onOpenRentalModal}
          className={`relative p-2 sm:p-2.5 rounded-xl bg-white border-2 shadow-2xs transition-all hover:shadow-md cursor-pointer active:scale-[0.99] select-none flex flex-col justify-between ${
            recommendedCart === '보관함 1' || recommendedCart === 'A보관함'
              ? 'border-blue-500 ring-2 ring-blue-100/80'
              : 'border-slate-200 hover:border-blue-300'
          }`}
        >
          {(recommendedCart === '보관함 1' || recommendedCart === 'A보관함') && (
            <div className="absolute -top-2 left-2.5 inline-flex items-center gap-0.5 px-2 py-0.2 rounded-full bg-blue-600 text-white text-[10px] font-black shadow-xs whitespace-nowrap">
              <Sparkles className="w-2.5 h-2.5" />
              <span>추천</span>
            </div>
          )}

          <div className="flex items-center justify-between">
            <div className="flex items-baseline gap-1.5">
              <h3 className="text-sm font-black text-slate-800 whitespace-nowrap">
                보관함
              </h3>
              <span className="text-3xl sm:text-4xl font-black text-blue-600 tracking-tight leading-none select-none">
                1
              </span>
            </div>

            <div className="text-right">
              <div className="text-lg sm:text-xl font-black text-blue-600 tracking-tight whitespace-nowrap leading-tight">
                {cartA.available}
                <span className="text-xs font-bold text-slate-400"> / {cartA.total}대</span>
              </div>
              <span
                className={`inline-block text-[10px] font-black px-1.5 py-0.2 rounded ${
                  cartA.available >= 15
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : cartA.available > 0
                    ? 'bg-amber-50 text-amber-700 border border-amber-200'
                    : 'bg-rose-50 text-rose-700 border border-rose-200'
                }`}
              >
                {cartA.available >= 15
                  ? '대여 여유'
                  : cartA.available > 0
                  ? '잔여 소량'
                  : '전량 대여중'}
              </span>
            </div>
          </div>

          {/* Progress Visual Bar */}
          <div className="mt-1 space-y-0.5">
            <div className="flex justify-between items-center gap-1 text-[11px] font-bold text-slate-600">
              <span className="inline-flex items-center gap-1 min-w-0">
                <span>보관 잔여율</span>
                {cartAPartialCount > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-orange-100 text-orange-800 border border-orange-300 text-[10px] font-black whitespace-nowrap"
                    title={`보관함 1 부분 미반납 ${cartAPartialCount}건${
                      cartAPartialTablets > 0 ? ` (${cartAPartialTablets}대)` : ''
                    }`}
                  >
                    <AlertTriangle className="w-2.5 h-2.5 text-orange-600 shrink-0" />
                    <span>
                      미반납 {cartAPartialTablets > 0 ? `${cartAPartialTablets}대` : `${cartAPartialCount}건`}
                    </span>
                  </span>
                )}
              </span>
              <span className="font-extrabold text-slate-800 whitespace-nowrap">{percentA}% ({cartA.rented}대 대여)</span>
            </div>
            <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden p-0.2 border border-slate-200/80 shadow-inner">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  cartA.available >= 15
                    ? 'bg-blue-600'
                    : cartA.available > 0
                    ? 'bg-amber-500'
                    : 'bg-rose-500'
                }`}
                style={{ width: `${percentA}%` }}
              />
            </div>
          </div>
        </div>

        {/* Cart 2 Card */}
        <div
          onClick={onOpenRentalModal}
          className={`relative p-2 sm:p-2.5 rounded-xl bg-white border-2 shadow-2xs transition-all hover:shadow-md cursor-pointer active:scale-[0.99] select-none flex flex-col justify-between ${
            recommendedCart === '보관함 2' || recommendedCart === 'B보관함'
              ? 'border-emerald-500 ring-2 ring-emerald-100/80'
              : 'border-slate-200 hover:border-emerald-300'
          }`}
        >
          {(recommendedCart === '보관함 2' || recommendedCart === 'B보관함') && (
            <div className="absolute -top-2 left-2.5 inline-flex items-center gap-0.5 px-2 py-0.2 rounded-full bg-emerald-600 text-white text-[10px] font-black shadow-xs whitespace-nowrap">
              <Sparkles className="w-2.5 h-2.5" />
              <span>추천</span>
            </div>
          )}

          <div className="flex items-center justify-between">
            <div className="flex items-baseline gap-1.5">
              <h3 className="text-sm font-black text-slate-800 whitespace-nowrap">
                보관함
              </h3>
              <span className="text-3xl sm:text-4xl font-black text-emerald-600 tracking-tight leading-none select-none">
                2
              </span>
            </div>

            <div className="text-right">
              <div className="text-lg sm:text-xl font-black text-emerald-600 tracking-tight whitespace-nowrap leading-tight">
                {cartB.available}
                <span className="text-xs font-bold text-slate-400"> / {cartB.total}대</span>
              </div>
              <span
                className={`inline-block text-[10px] font-black px-1.5 py-0.2 rounded ${
                  cartB.available >= 15
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : cartB.available > 0
                    ? 'bg-amber-50 text-amber-700 border border-amber-200'
                    : 'bg-rose-50 text-rose-700 border border-rose-200'
                }`}
              >
                {cartB.available >= 15
                  ? '대여 여유'
                  : cartB.available > 0
                  ? '잔여 소량'
                  : '전량 대여중'}
              </span>
            </div>
          </div>

          {/* Progress Visual Bar */}
          <div className="mt-1 space-y-0.5">
            <div className="flex justify-between items-center gap-1 text-[11px] font-bold text-slate-600">
              <span className="inline-flex items-center gap-1 min-w-0">
                <span>보관 잔여율</span>
                {cartBPartialCount > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-orange-100 text-orange-800 border border-orange-300 text-[10px] font-black whitespace-nowrap"
                    title={`보관함 2 부분 미반납 ${cartBPartialCount}건${
                      cartBPartialTablets > 0 ? ` (${cartBPartialTablets}대)` : ''
                    }`}
                  >
                    <AlertTriangle className="w-2.5 h-2.5 text-orange-600 shrink-0" />
                    <span>
                      미반납 {cartBPartialTablets > 0 ? `${cartBPartialTablets}대` : `${cartBPartialCount}건`}
                    </span>
                  </span>
                )}
              </span>
              <span className="font-extrabold text-slate-800 whitespace-nowrap">{percentB}% ({cartB.rented}대 대여)</span>
            </div>
            <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden p-0.2 border border-slate-200/80 shadow-inner">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  cartB.available >= 15
                    ? 'bg-emerald-600'
                    : cartB.available > 0
                    ? 'bg-amber-500'
                    : 'bg-rose-500'
                }`}
                style={{ width: `${percentB}%` }}
              />
            </div>
          </div>
        </div>

        {/* Quick Summary & Action Card */}
        <div className="p-2 sm:p-2.5 rounded-xl bg-gradient-to-br from-slate-900 via-slate-800 to-indigo-950 text-white shadow-2xs flex flex-col justify-between select-none">
          <div>
            <div className="flex items-center justify-between text-slate-300 text-xs font-bold">
              <span className="flex items-center gap-1.5">
                <Tablet className="w-3.5 h-3.5 text-blue-400" />
                전체 보유 수량
              </span>
              <div className="flex items-center gap-1.5">
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-bold border ${
                    battery.charging
                      ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-300'
                      : 'bg-rose-950/70 border-rose-500/50 text-rose-300'
                  }`}
                >
                  {battery.charging ? (
                    <PlugZap className="w-2.5 h-2.5 text-emerald-400 animate-pulse" />
                  ) : (
                    <ZapOff className="w-2.5 h-2.5 text-rose-400" />
                  )}
                  <span>{battery.charging ? '충전 중' : '방전 중'} {battery.level}%</span>
                </span>
                <span className="px-1.5 py-0.2 rounded-md bg-slate-700/80 border border-slate-600 text-slate-200 text-[10px] font-semibold">
                  실시간
                </span>
              </div>
            </div>

            <div className="mt-0.5 flex items-baseline justify-between gap-1.5 leading-tight flex-wrap">
              <div className="flex items-baseline gap-1.5">
                <span className="text-lg sm:text-xl font-black text-white">{totalAvailable}</span>
                <span className="text-slate-300 text-xs font-semibold">/ 60대 즉시 가능</span>
              </div>
              {partialUnreturnedCount > 0 && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-orange-500/20 border border-orange-400/50 text-orange-300 text-[10px] font-black whitespace-nowrap"
                  title={
                    partialUnreturnedTablets > 0
                      ? `부분 미반납 ${partialUnreturnedCount}건 (잔여 ${partialUnreturnedTablets}대 미회수)`
                      : `부분 미반납 ${partialUnreturnedCount}건 확인 필요`
                  }
                >
                  <AlertTriangle className="w-2.5 h-2.5 text-orange-400 shrink-0" />
                  <span>
                    부분 미반납 {partialUnreturnedCount}건
                    {partialUnreturnedTablets > 0 ? ` (${partialUnreturnedTablets}대)` : ''}
                  </span>
                </span>
              )}
            </div>

            <div className="mt-1 grid grid-cols-2 gap-1.5 text-xs">
              <div className="px-2 py-0.5 sm:py-1 rounded-lg bg-slate-800/80 border border-slate-700/80 flex items-center justify-between">
                <span className="text-slate-400 text-[10px] font-medium">현재 사용</span>
                <span className="text-xs font-black text-amber-400">
                  {60 - totalAvailable}대
                </span>
              </div>
              <div className="px-2 py-0.5 sm:py-1 rounded-lg bg-slate-800/80 border border-slate-700/80 flex items-center justify-between">
                <span className="text-slate-400 text-[10px] font-medium">진행 대여</span>
                <span className="text-xs font-black text-blue-400">
                  {activeRentalsCount}건
                </span>
              </div>
            </div>
          </div>

          {/* Compact touch button */}
          <button
            type="button"
            onClick={onOpenRentalModal}
            disabled={totalAvailable <= 0}
            className="mt-1.5 w-full h-7.5 sm:h-8 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 disabled:text-slate-500 active:scale-95 text-white font-bold text-xs shadow-xs shadow-blue-600/30 flex items-center justify-center gap-1.5 transition cursor-pointer"
          >
            <Tablet className="w-3.5 h-3.5" />
            <span>신규 대여 신청</span>
            <ArrowRight className="w-3.5 h-3.5 stroke-[2.5]" />
          </button>
        </div>
      </div>
    </div>
  );
};

export { WeeklyRentalChart } from './WeeklyRentalChart';
