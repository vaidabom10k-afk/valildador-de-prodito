import { GoogleGenAI } from '@google/genai';
import type {
  ActionType,
  ChatMessage,
  LifecyclePhase,
  MathSnapshot,
  OutcomeDiagnostic,
  TenantStateBundle,
} from '../types/domain.ts';
import type { LlmClient } from './decisionEngine.ts';
import { findCostForDate } from './outcomeEvaluator.ts';
import { computeMathSnapshot } from './decisionEngine.ts';

export const GEMINI_MODEL = 'gemini-helium';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY não configurada no servidor.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const LAYER2_SYSTEM_INSTRUCTION = [
  'Você é o estrategista da Camada 2 de um gestor de produtos para TikTok Shop.',
  'Regras absolutas:',
  '1. Nunca recalcule, altere ou invente margem, break-even, ROAS, CPA ou elasticidade. Use apenas os valores de math_snapshot.',
  '2. Escolha action_type EXCLUSIVAMENTE dentro de allowed_actions fornecida no input.',
  '3. Se proposed_price for preenchido, respeite o intervalo [min_safe_price, max_allowed_price] informado em bounds; caso contrário, use null.',
  '4. Se proposed_ad_budget for preenchido, não exceda max_ad_budget_cap informado em bounds; caso contrário, use null.',
  '5. Escreva rationale_text em português objetivo, citando o motivo numérico do snapshot e sem promessas de lucro garantido.',
  '6. Responda estritamente no JSON Schema configurado.',
].join('\n');

const DECISION_TIMEOUT_MS = 15000;

export const geminiDecisionClient: LlmClient = {
  async decide(input: {
    productId: string;
    externalSkuId: string;
    productTitle: string;
    phase: LifecyclePhase;
    autonomyMode: string;
    allowedActions: ActionType[];
    snapshot: MathSnapshot;
    guardrailReasons: string[];
    diagnostics: OutcomeDiagnostic[];
  }): Promise<unknown> {
    const ai = getAiClient();

    const minSafePrice = Number((input.snapshot.break_even_price * 1.05).toFixed(2));
    const maxAllowedPrice = Number((input.snapshot.observed_price * 1.08).toFixed(2));
    const maxAdBudgetCap = Number(Math.max(input.snapshot.max_cpa * 5, 150).toFixed(2));

    const prompt = JSON.stringify(
      {
        external_sku_id: input.externalSkuId,
        product_title: input.productTitle,
        lifecycle_phase: input.phase,
        autonomy_mode: input.autonomyMode,
        allowed_actions: input.allowedActions,
        bounds: {
          min_safe_price: minSafePrice,
          max_allowed_price: maxAllowedPrice,
          max_ad_budget_cap: maxAdBudgetCap,
        },
        guardrail_reasons: input.guardrailReasons,
        math_snapshot: input.snapshot,
        outcome_win_rate_diagnostics: input.diagnostics,
      },
      null,
      2,
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('gemini_decision_timeout')), DECISION_TIMEOUT_MS);
      });

      const interaction = await Promise.race([
        ai.interactions.create({
          model: GEMINI_MODEL,
          system_instruction: LAYER2_SYSTEM_INSTRUCTION,
          input: prompt,
          store: false,
          generation_config: {
            thinking_level: 'low',
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                action_type: {
                  type: 'string',
                  enum: [
                    'hold_price',
                    'test_price_increase',
                    'cap_price',
                    'recommend_ads_test',
                    'activate_affiliates',
                    'pause_ads_guardrail',
                  ],
                },
                proposed_price: { type: ['number', 'null'] },
                proposed_ad_budget: { type: ['number', 'null'] },
                rationale_text: { type: 'string' },
                confidence_score: { type: 'number' },
              },
              required: [
                'action_type',
                'proposed_price',
                'proposed_ad_budget',
                'rationale_text',
                'confidence_score',
              ],
            },
          },
        }),
        timeoutPromise,
      ]);

      const rawText = interaction.output_text?.trim() ?? '';
      if (!rawText) {
        throw new Error('gemini_empty_response');
      }
      return JSON.parse(rawText);
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
};

export async function generateAdCampaignPlan(params: {
  productTitle: string;
  externalSkuId: string;
  snapshot: MathSnapshot;
  simulatedDailyBudget: number;
  simulatedCpa: number;
  safetyMarginPct: number;
  targetRoas: number;
  projectedDailyNetProfit: number;
}): Promise<string> {
  const ai = getAiClient();

  const interaction = await ai.interactions.create({
    model: GEMINI_MODEL,
    system_instruction:
      'Você é um especialista sênior em mídia paga para TikTok Shop. ' +
      'Com base exclusivamente nos indicadores financeiros verificados abaixo, produza um plano objetivo e acionável em português (Markdown limpo com títulos curtos e listas objetivas) contendo: ' +
      '1) Veredito de viabilidade financeira; ' +
      '2) Estrutura sugerida da campanha de teste no TikTok Ads Manager (objetivo, orçamento diário, lance/CPA limite e duração do teste); ' +
      '3) Critérios rígidos de parada automática (stop-loss de CPA, ROAS mínimo e taxa de reembolso); ' +
      '4) Três ângulos de criativo nativo para TikTok Shop coerentes com o produto. ' +
      'Nunca altere os números fornecidos e não invente métricas externas.',
    input: JSON.stringify(params, null, 2),
    store: false,
    generation_config: {
      thinking_level: 'low',
    },
  });

  const text = interaction.output_text?.trim();
  if (!text) {
    throw new Error('Google AI retornou uma resposta vazia para o plano de anúncios.');
  }
  return text;
}

export function buildOperationContextForChat(
  bundle: TenantStateBundle,
  focusProductId: string | null,
  diagnostics: OutcomeDiagnostic[],
): string {
  const today = new Date().toISOString().slice(0, 10);
  const productsToInclude = focusProductId
    ? bundle.products.filter((p) => p.id === focusProductId)
    : bundle.products.slice(0, 15);

  const productSummaries = productsToInclude.map((p) => {
    const metrics = bundle.dailyMetrics
      .filter((m) => m.productId === p.id)
      .sort((a, b) => a.metricDate.localeCompare(b.metricDate))
      .slice(-14);
    const cost = findCostForDate(bundle.costProfiles, p.id, today);
    const snap =
      metrics.length > 0
        ? computeMathSnapshot(metrics, cost, bundle.profile.dailyFixedOverhead)
        : null;
    const latestDec = bundle.decisions.find((d) => d.productId === p.id) ?? null;

    return {
      id: p.id,
      sku: p.externalSkuId,
      titulo: p.title,
      fase: p.lifecyclePhase,
      autonomia: p.autonomyMode,
      possui_custo_vigente: Boolean(cost),
      custo_vigente: cost
        ? {
            valid_from: cost.validFrom,
            cogs: cost.unitCogs,
            embalagem: cost.packagingCost,
            fixo_unit: cost.fixedOverheadPerUnit,
            imposto_pct: cost.taxRate,
            provisao_devolucao_pct: cost.returnProvisionRate,
          }
        : null,
      dias_coletados_14d: metrics.length,
      dias_incompletos: metrics.filter((m) => !m.isComplete).length,
      math_snapshot: snap,
      ultima_decisao: latestDec
        ? {
            acao: latestDec.actionType,
            status: latestDec.executionStatus,
            guardrails_passed: latestDec.guardrailsPassed,
            guardrail_reasons: latestDec.guardrailReasons,
            preco_proposto: latestDec.proposedPrice,
            orcamento_ads_proposto: latestDec.proposedAdBudget,
            justificativa: latestDec.rationaleText,
          }
        : null,
    };
  });

  return JSON.stringify(
    {
      loja: {
        shop_id: bundle.profile.shopId,
        moeda: bundle.profile.currency,
        fase_rollout: bundle.profile.rolloutPhase,
        kill_switch_ativo: bundle.profile.killSwitchActive,
        total_skus: bundle.products.length,
        decisoes_pendentes: bundle.decisions.filter((d) => d.executionStatus === 'pending_approval')
          .length,
      },
      foco_produto: focusProductId ?? 'toda_operacao',
      produtos: productSummaries,
      diagnostico_taxa_de_acerto_7d: diagnostics,
    },
    null,
    2,
  );
}

export async function streamAdvisorChat(params: {
  history: ChatMessage[];
  userMessage: string;
  operationContextJson: string;
  onDelta: (chunk: string) => void;
}): Promise<string> {
  const ai = getAiClient();

  const recentTurns = params.history.slice(-12);
  const inputSteps: Array<
    | { type: 'user_input'; content: Array<{ type: 'text'; text: string }> }
    | { type: 'model_output'; content: Array<{ type: 'text'; text: string }> }
  > = [];

  for (const msg of recentTurns) {
    if (msg.role === 'user') {
      inputSteps.push({
        type: 'user_input',
        content: [{ type: 'text', text: msg.content }],
      });
    } else {
      inputSteps.push({
        type: 'model_output',
        content: [{ type: 'text', text: msg.content }],
      });
    }
  }

  inputSteps.push({
    type: 'user_input',
    content: [{ type: 'text', text: params.userMessage }],
  });

  const stream = await ai.interactions.create({
    model: GEMINI_MODEL,
    system_instruction:
      'Você é o Gestor de Inteligência Artificial do Validador de Produtos para TikTok Shop. ' +
      'Responda em português do Brasil com clareza financeira, objetividade executiva e rigor matemático. ' +
      'Baseie todas as análises estritamente no contexto operacional real abaixo (extraído do banco de dados e do motor determinístico da Camada 1). ' +
      'Se algum produto estiver bloqueado por guardrails (falta de custo vigente, dias incompletos, estoque < 10 dias ou reembolso > 12%), explique claramente qual trava atuou e o que o operador precisa corrigir antes de subir preço ou anunciar. ' +
      'Nunca invente números ausentes.\n\n' +
      `CONTEXTO OPERACIONAL ATUAL:\n${params.operationContextJson}`,
    input: inputSteps as unknown as string,
    stream: true,
    store: false,
    generation_config: {
      thinking_level: 'low',
    },
  });

  let fullText = '';
  for await (const event of stream) {
    if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
      fullText += event.delta.text;
      params.onDelta(event.delta.text);
    }
  }

  return fullText;
}
