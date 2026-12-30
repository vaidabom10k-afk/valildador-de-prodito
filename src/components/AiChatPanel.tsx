import { useEffect, useMemo, useRef, useState } from 'react';
import { Send, Sparkles, X } from 'lucide-react';
import type { ChatMessage, Product } from '../types/domain.ts';
import { formatDateTime } from '../lib/format.ts';

interface AiChatPanelProps {
  mode: 'page' | 'drawer';
  products: Product[];
  messages: ChatMessage[];
  selectedProductId: string | null;
  onSelectProductId: (productId: string | null) => void;
  onSendMessage: (
    message: string,
    productId: string | null,
    onDelta: (chunk: string) => void,
  ) => Promise<void>;
  onClose?: () => void;
}

const QUICK_PROMPTS = [
  'Faça o briefing financeiro completo da operação hoje e aponte prioridades.',
  'Qual produto tem maior margem real para testar aumento de preço sem perder giro?',
  'Quais produtos estão bloqueados por guardrails ou risco de ruptura de estoque?',
  'Compare meu ROAS mínimo de break-even e indique se vale iniciar TikTok Ads agora.',
];

export function AiChatPanel({
  mode,
  products,
  messages,
  selectedProductId,
  onSelectProductId,
  onSendMessage,
  onClose,
}: AiChatPanelProps) {
  const [input, setInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);

  const visibleMessages = useMemo(() => {
    if (!selectedProductId) return messages;
    return messages.filter(
      (m) => m.productId === selectedProductId || m.productId === null,
    );
  }, [messages, selectedProductId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, streamingText, pendingUserText]);

  const sendText = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || isStreaming) return;
    setErrorMsg(null);
    setInput('');
    setPendingUserText(trimmed);
    setStreamingText('');
    setIsStreaming(true);

    try {
      await onSendMessage(trimmed, selectedProductId, (chunk) => {
        setStreamingText((prev) => prev + chunk);
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Erro ao consultar o Google AI. Tente novamente.',
      );
    } finally {
      setIsStreaming(false);
      setPendingUserText(null);
      setStreamingText('');
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendText(input);
  };

  const containerClass =
    mode === 'drawer'
      ? 'flex h-full flex-col bg-white'
      : 'flex h-[calc(100vh-148px)] min-h-[560px] flex-col rounded-lg border border-[#E2E8F0] bg-white';

  return (
    <div className={containerClass}>
      {/* Cabeçalho do Chat */}
      <div className="flex items-center justify-between gap-3 border-b border-[#E2E8F0] px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-[#1D4ED8]" />
            <h2 className="truncate text-sm font-semibold text-[#0F172A]">
              Chat Analítico — Google AI
            </h2>
          </div>
          <p className="mt-0.5 truncate text-xs text-[#64748B]">
            Respostas ancoradas no snapshot matemático, guardrails e auditoria 7d
          </p>
        </div>

        {mode === 'drawer' && onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar painel de chat"
            className="rounded-md p-1.5 text-[#64748B] hover:bg-[#F8FAFC] hover:text-[#0F172A]"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Seletor de Contexto */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] bg-[#F8FAFC] px-5 py-2.5 text-xs">
        <span className="font-medium text-[#475569]">Escopo de análise:</span>
        <select
          value={selectedProductId ?? ''}
          onChange={(e) => onSelectProductId(e.target.value || null)}
          className="max-w-[260px] rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
        >
          <option value="">Toda a operação da loja</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.externalSkuId} — {p.title}
            </option>
          ))}
        </select>
      </div>

      {/* Mensagens */}
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-5">
        {visibleMessages.length === 0 && !pendingUserText && (
          <div className="space-y-4 py-4">
            <p className="text-sm text-[#475569]">
              Pergunte sobre margem líquida, break-even, elasticidade de preço, viabilidade de
              anúncios ou qualquer decisão recomendada pelo motor.
            </p>
            <div className="grid grid-cols-1 gap-2">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void sendText(prompt)}
                  className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-2.5 text-left text-xs text-[#0F172A] transition-colors hover:border-[#CBD5E1] hover:bg-white"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {visibleMessages.map((msg) => (
          <div
            key={msg.id}
            className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
          >
            <div
              className={`max-w-[88%] rounded-lg px-4 py-3 text-sm leading-relaxed ${
                msg.role === 'user'
                  ? 'bg-[#0F172A] text-white'
                  : 'border border-[#E2E8F0] bg-[#F8FAFC] text-[#0F172A]'
              }`}
            >
              <div className="whitespace-pre-wrap">{msg.content}</div>
            </div>
            <span className="mt-1 font-mono text-[10px] tabular-nums text-[#94A3B8]">
              {msg.role === 'user' ? 'Operador' : 'Google AI'} · {formatDateTime(msg.createdAt)}
            </span>
          </div>
        ))}

        {pendingUserText && (
          <div className="flex flex-col items-end">
            <div className="max-w-[88%] rounded-lg bg-[#0F172A] px-4 py-3 text-sm leading-relaxed text-white">
              <div className="whitespace-pre-wrap">{pendingUserText}</div>
            </div>
          </div>
        )}

        {isStreaming && (
          <div className="flex flex-col items-start">
            <div className="max-w-[88%] rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-4 py-3 text-sm leading-relaxed text-[#0F172A]">
              <div className="whitespace-pre-wrap">
                {streamingText || 'Analisando snapshot matemático e guardrails...'}
              </div>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-xs text-[#991B1B]">
            {errorMsg}
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Formulário de Envio */}
      <form
        onSubmit={handleSubmit}
        className="border-t border-[#E2E8F0] bg-white px-4 py-3"
      >
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendText(input);
              }
            }}
            disabled={isStreaming}
            placeholder="Pergunte sobre preço, margem real, estoque ou campanha..."
            className="flex-1 resize-none rounded-md border border-[#CBD5E1] px-3 py-2 text-sm text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none disabled:bg-[#F8FAFC]"
          />
          <button
            type="submit"
            disabled={isStreaming || !input.trim()}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[#1D4ED8] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-50"
          >
            <Send className="h-4 w-4" />
            Enviar
          </button>
        </div>
      </form>
    </div>
  );
}
