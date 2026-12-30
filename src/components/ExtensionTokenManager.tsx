import { useState } from 'react';
import { Check, Copy, KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import type { ExtensionToken } from '../types/domain.ts';
import { formatDateTime } from '../lib/format.ts';

export interface ExtensionTokenManagerProps {
  shopId: string;
  tokens: ExtensionToken[];
  busyAction: string | null;
  onCreateToken: (
    label: string,
  ) => Promise<{ token: ExtensionToken; rawBearerToken: string } | null>;
  onRotateTokens: (options: {
    graceHours: number;
    expiresInDays: number;
    revokePreviousImmediately: boolean;
    label?: string;
  }) => Promise<{
    token: ExtensionToken;
    rawBearerToken: string;
    graceUntil: string | null;
    expiresAt: string;
  } | null>;
  onRevokeToken: (tokenId: string) => Promise<void>;
}

export function ExtensionTokenManager({
  shopId,
  tokens,
  busyAction,
  onCreateToken,
  onRotateTokens,
  onRevokeToken,
}: ExtensionTokenManagerProps) {
  const [tokenLabel, setTokenLabel] = useState('Chrome Operação Principal');
  const [graceHours, setGraceHours] = useState('24');
  const [expiresInDays, setExpiresInDays] = useState('90');
  const [revokeImmediately, setRevokeImmediately] = useState(false);
  const [freshSecret, setFreshSecret] = useState<{
    bearerToken: string;
    prefix: string;
    notice: string | null;
  } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await onCreateToken(tokenLabel.trim() || 'Chrome MV3');
    if (res) {
      setFreshSecret({
        bearerToken: res.rawBearerToken,
        prefix: res.token.tokenPrefix,
        notice: null,
      });
      setTokenLabel('Chrome Operação Principal');
    }
  };

  const handleRotate = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedGrace = Math.min(168, Math.max(0, Math.round(Number(graceHours) || 0)));
    const parsedExpires = Math.min(365, Math.max(1, Math.round(Number(expiresInDays) || 90)));
    const res = await onRotateTokens({
      graceHours: parsedGrace,
      expiresInDays: parsedExpires,
      revokePreviousImmediately: revokeImmediately,
      label: tokenLabel.trim() || undefined,
    });
    if (res) {
      setFreshSecret({
        bearerToken: res.rawBearerToken,
        prefix: res.token.tokenPrefix,
        notice: res.graceUntil
          ? `Tokens anteriores permanecem válidos até ${formatDateTime(res.graceUntil)} (janela de graça). Novo token expira em ${formatDateTime(res.expiresAt)}.`
          : `Tokens anteriores revogados imediatamente. Novo token expira em ${formatDateTime(res.expiresAt)}.`,
      });
    }
  };

  const copySecret = async () => {
    if (!freshSecret) return;
    try {
      await navigator.clipboard.writeText(freshSecret.bearerToken);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      setCopiedSecret(false);
    }
  };

  return (
    <section className="rounded-lg border border-[#E2E8F0] bg-white">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
        <div>
          <h2 className="text-base font-semibold text-[#0F172A]">
            Gestão de Tokens da Extensão MV3 (Hash SHA-256)
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Escopo vinculado ao <span className="font-mono">shop_id</span>{' '}
            <span className="font-mono font-medium text-[#0F172A]">{shopId}</span>. Gere,
            rotacione com janela de graça ou revogue imediatamente.
          </p>
        </div>

        <form onSubmit={(e) => void handleCreate(e)} className="flex items-center gap-2">
          <input
            type="text"
            value={tokenLabel}
            onChange={(e) => setTokenLabel(e.target.value)}
            placeholder="Rótulo do dispositivo"
            className="rounded-md border border-[#CBD5E1] px-3 py-2 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
          />
          <button
            type="submit"
            disabled={busyAction === 'create_token'}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[#1D4ED8] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Gerar novo token
          </button>
        </form>
      </div>

      {/* Formulário de Rotação Controlada */}
      <form
        onSubmit={(e) => void handleRotate(e)}
        className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] bg-[#F8FAFC] px-6 py-3"
      >
        <div className="flex flex-wrap items-center gap-3 text-xs text-[#475569]">
          <span className="font-medium text-[#0F172A]">
            Rotação (<span className="font-mono">/v1/shops/{shopId}/extension-tokens/rotate</span>):
          </span>
          <label className="inline-flex items-center gap-1.5">
            <span>Graça (h)</span>
            <input
              type="number"
              min={0}
              max={168}
              value={graceHours}
              onChange={(e) => setGraceHours(e.target.value)}
              disabled={revokeImmediately}
              className="w-16 rounded border border-[#CBD5E1] bg-white px-2 py-1 font-mono text-xs text-[#0F172A] disabled:opacity-50"
            />
          </label>
          <label className="inline-flex items-center gap-1.5">
            <span>Validade (dias)</span>
            <input
              type="number"
              min={1}
              max={365}
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
              className="w-16 rounded border border-[#CBD5E1] bg-white px-2 py-1 font-mono text-xs text-[#0F172A]"
            />
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={revokeImmediately}
              onChange={(e) => setRevokeImmediately(e.target.checked)}
              className="rounded border-[#CBD5E1]"
            />
            <span>Revogar anteriores na hora</span>
          </label>
        </div>

        <button
          type="submit"
          disabled={busyAction === 'rotate_tokens'}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F1F5F9] disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5 text-[#1D4ED8]" />
          {busyAction === 'rotate_tokens' ? 'Rotacionando...' : 'Rotacionar token'}
        </button>
      </form>

      {/* Exibição única do segredo bruto */}
      {freshSecret && (
        <div role="status" className="border-b border-[#BBF7D0] bg-[#F0FDF4] px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold text-[#166534]">
                Novo token gerado — copie agora (este segredo não será exibido novamente)
              </p>
              <p className="mt-1 break-all font-mono text-xs text-[#14532D]">
                {freshSecret.bearerToken}
              </p>
              <p className="mt-1 text-[11px] text-[#15803D]">
                Prefixo: <span className="font-mono">{freshSecret.prefix}</span>
                {freshSecret.notice ? ` · ${freshSecret.notice}` : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void copySecret()}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#86EFAC] bg-white px-3 py-1.5 text-xs font-medium text-[#166534] hover:bg-[#DCFCE7]"
            >
              {copiedSecret ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedSecret ? 'Copiado' : 'Copiar segredo'}
            </button>
          </div>
        </div>
      )}

      {tokens.length === 0 ? (
        <div className="px-6 py-8 text-center text-sm text-[#64748B]">
          Nenhum token ativo gerado. Crie ou rotacione um token acima para autenticar sua extensão
          Chrome.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                <th className="px-6 py-3">Rótulo</th>
                <th className="px-4 py-3">Prefixo</th>
                <th className="px-4 py-3">Escopo</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Janela de graça / Validade</th>
                <th className="px-4 py-3">Último uso</th>
                <th className="px-6 py-3 text-right">Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {tokens.map((tok) => {
                const nowMs = Date.now();
                const isRevoked = Boolean(tok.revokedAt);
                const isGraceExpired = Boolean(
                  tok.graceUntil && Date.parse(tok.graceUntil) <= nowMs,
                );
                const isExpired = Boolean(tok.expiresAt && Date.parse(tok.expiresAt) <= nowMs);
                const inGrace = Boolean(tok.graceUntil && !isRevoked && !isGraceExpired);
                const isActive = !isRevoked && !isGraceExpired && !isExpired;
                const statusLabel = isRevoked
                  ? 'Revogado'
                  : isGraceExpired || isExpired
                    ? 'Expirado'
                    : inGrace
                      ? 'Em graça'
                      : 'Ativo';
                const statusClass =
                  isRevoked || isGraceExpired || isExpired
                    ? 'text-[#DC2626]'
                    : inGrace
                      ? 'text-[#D97706]'
                      : 'text-[#16A34A]';

                return (
                  <tr key={tok.id} className="hover:bg-[#F8FAFC]">
                    <td className="px-6 py-3 font-medium text-[#0F172A]">{tok.label}</td>
                    <td className="px-4 py-3 font-mono text-[#475569]">{tok.tokenPrefix}…</td>
                    <td className="px-4 py-3 font-mono text-[#475569]">
                      {tok.scope ?? 'ingest:write'}
                    </td>
                    <td className="px-4 py-3 font-medium">
                      <span className={statusClass}>{statusLabel}</span>
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums text-[#64748B]">
                      {tok.graceUntil
                        ? `Graça até ${formatDateTime(tok.graceUntil)}`
                        : tok.expiresAt
                          ? `Expira ${formatDateTime(tok.expiresAt)}`
                          : formatDateTime(tok.createdAt)}
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums text-[#64748B]">
                      {formatDateTime(tok.lastUsedAt)}
                    </td>
                    <td className="px-6 py-3 text-right">
                      {isActive ? (
                        <button
                          type="button"
                          onClick={() => void onRevokeToken(tok.id)}
                          disabled={busyAction === `revoke_${tok.id}`}
                          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-[#DC2626] hover:underline disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Revogar
                        </button>
                      ) : (
                        <span className="text-[#94A3B8]">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
