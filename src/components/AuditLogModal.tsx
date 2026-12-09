import {
  AlertTriangle,
  Clock,
  FileText,
  Filter,
  History,
  Loader2,
  LogIn,
  Mail,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import React, { useMemo, useRef, useState } from 'react';
import { isApprovedAdmin } from '../services/authService';
import { AuditLog, AuthUser } from '../types';
import { ScrollToTopButton } from './ScrollToTopButton';

interface AuditLogModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser?: AuthUser | null;
  auditLogs: AuditLog[];
  isLoading?: boolean;
  errorMessage?: string | null;
  onRefresh?: () => void | Promise<void>;
  onOpenLogin?: () => void;
}

export const AuditLogModal: React.FC<AuditLogModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  auditLogs,
  isLoading = false,
  errorMessage = null,
  onRefresh,
  onOpenLogin,
}) => {
  const [search, setSearch] = useState('');
  const [filterAction, setFilterAction] = useState<string>('ALL');
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);

  const sortedLogs = useMemo(() => {
    const seen = new Map<string, AuditLog>();
    for (const log of auditLogs) {
      if (!log) continue;
      const key = log.id || `${log.createdAt || log.timestamp}_${log.userEmail}_${log.action}`;
      if (!seen.has(key)) {
        seen.set(key, log);
      }
    }
    return Array.from(seen.values()).sort((a, b) => {
      const isoA = a.createdAt || a.timestamp || '';
      const isoB = b.createdAt || b.timestamp || '';
      const diff = (new Date(isoB).getTime() || 0) - (new Date(isoA).getTime() || 0);
      if (diff !== 0) return diff;
      return isoB.localeCompare(isoA);
    });
  }, [auditLogs]);

  if (!isOpen || !isApprovedAdmin(currentUser)) return null;

  const actions = Array.from(new Set(sortedLogs.map((l) => l.action)));

  const filteredLogs = sortedLogs.filter((log) => {
    if (filterAction !== 'ALL' && log.action !== filterAction) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      const match =
        (log.userEmail || '').toLowerCase().includes(q) ||
        (log.summary || '').toLowerCase().includes(q) ||
        (log.details && log.details.toLowerCase().includes(q)) ||
        (log.action || '').toLowerCase().includes(q);
      if (!match) return false;
    }
    return true;
  });

  const getActionBadgeClass = (action: string) => {
    if (action.includes('삭제')) return 'bg-rose-100 text-rose-800';
    if (action.includes('연장')) return 'bg-indigo-100 text-indigo-800';
    if (action.includes('설정')) return 'bg-amber-100 text-amber-900';
    if (action.includes('백업') || action.includes('복원')) return 'bg-violet-100 text-violet-800';
    if (action.includes('기기')) return 'bg-cyan-100 text-cyan-800';
    if (action.includes('화이트리스트')) return 'bg-purple-100 text-purple-800';
    if (action.includes('반납')) return 'bg-emerald-100 text-emerald-800';
    if (action.includes('대여')) return 'bg-blue-100 text-blue-800';
    return 'bg-slate-200 text-slate-800';
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/50 overflow-hidden">
      <div className="w-full max-w-4xl bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden my-auto max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-slate-900 via-slate-800 to-indigo-950 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-white/10 flex items-center justify-center">
              <History className="w-6 h-6 text-blue-400" />
            </div>
            <div>
              <h3 className="text-xl font-black tracking-tight">시스템 감사 및 변경 이력 로그</h3>
              <p className="text-xs text-slate-300">
                수정자 고유 ID/이메일 · 수정일시 · 수행 작업 · 변경 내역 요약 (누적 {sortedLogs.length}건 · 최신순)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-12 h-12 rounded-2xl text-slate-400 hover:text-white hover:bg-white/10 flex items-center justify-center transition active:scale-95 cursor-pointer"
            aria-label="닫기"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Server Sync / Auth Warning Banner */}
        {errorMessage && (
          <div className="px-5 py-3 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950 shrink-0">
            <div className="flex items-center gap-2 font-bold">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            {onOpenLogin && (
              <button
                type="button"
                onClick={onOpenLogin}
                className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Google 관리자 로그인</span>
              </button>
            )}
          </div>
        )}

        {/* Filter Toolbar (Tablet Touch Enhanced) */}
        <div className="p-4 sm:p-5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3.5 shrink-0 text-xs sm:text-sm">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="작업자 이메일, 요약 내용 검색..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-12 pl-10 pr-4 rounded-2xl border border-slate-300 bg-white text-sm font-medium text-slate-900 focus:outline-none focus:border-blue-500 shadow-xs"
            />
          </div>

          <div className="flex items-center gap-2 select-none">
            <span className="text-slate-600 font-bold flex items-center gap-1.5 text-xs sm:text-sm">
              <Filter className="w-4 h-4" />
              작업 필터:
            </span>
            <select
              value={filterAction}
              onChange={(e) => setFilterAction(e.target.value)}
              className="h-12 px-4 rounded-2xl border border-slate-300 bg-white text-xs sm:text-sm font-bold text-slate-800 shadow-xs cursor-pointer"
            >
              <option value="ALL">전체 작업 ({sortedLogs.length})</option>
              {actions.map((act) => (
                <option key={act} value={act}>
                  {act}
                </option>
              ))}
            </select>
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                disabled={isLoading}
                className="h-12 px-3.5 rounded-2xl border border-slate-300 bg-white hover:bg-slate-100 text-xs font-bold text-slate-700 flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-60"
                title="최신 감사 로그 새로고침"
              >
                <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
                <span>새로고침</span>
              </button>
            )}
          </div>
        </div>

        {/* Logs List Table */}
        <div className="relative flex-1 min-h-0 flex flex-col">
          <div ref={scrollBodyRef} className="flex-1 overflow-y-auto p-4 divide-y divide-slate-100">
            {isLoading && sortedLogs.length === 0 ? (
              <div className="py-16 text-center text-slate-500">
                <Loader2 className="w-7 h-7 mx-auto animate-spin text-blue-600 mb-2" />
                <p className="text-sm font-bold text-slate-600">누적 감사 로그를 불러오는 중입니다...</p>
              </div>
            ) : filteredLogs.length === 0 ? (
              <div className="py-16 text-center text-slate-400">
                <FileText className="w-10 h-10 mx-auto stroke-1 text-slate-300 mb-2" />
                <p className="text-sm font-bold text-slate-600">감사 로그 내역이 없습니다.</p>
              </div>
            ) : (
              filteredLogs.map((log) => {
                const rawTime = log.createdAt || log.timestamp;
                const parsedDate = rawTime ? new Date(rawTime) : null;
                const dateStr =
                  parsedDate && !Number.isNaN(parsedDate.getTime())
                    ? parsedDate.toLocaleString('ko-KR', {
                        year: 'numeric',
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })
                    : '-';

                return (
                  <div key={log.id} className="py-3.5 first:pt-0 last:pb-0 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded-md text-[11px] font-black ${getActionBadgeClass(
                            log.action
                          )}`}
                        >
                          {log.action}
                        </span>
                        <span className="text-xs font-bold text-slate-900">{log.summary}</span>
                      </div>

                      <div className="flex items-center gap-1.5 text-[11px] text-slate-500 font-mono">
                        <Clock className="w-3 h-3 text-slate-400" />
                        <span>{dateStr}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
                      <span className="flex items-center gap-1">
                        <Mail className="w-3 h-3 text-slate-400" />
                        <strong>작업자:</strong> {log.userEmail}
                      </span>
                      <span className="font-mono text-slate-400 truncate max-w-[200px]">
                        UID: {log.userId}
                      </span>
                      {log.details && (
                        <span className="text-slate-600 bg-slate-50 px-2 py-0.5 rounded border border-slate-200/60">
                          {log.details}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <ScrollToTopButton
            containerRef={scrollBodyRef}
            watchKey={`${filterAction}-${search}-${filteredLogs.length}`}
          />
        </div>
      </div>
    </div>
  );
};
