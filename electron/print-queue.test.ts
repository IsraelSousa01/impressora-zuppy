/**
 * electron/print-queue.test.ts
 *
 * Cobre a decisão do cutover de 58mm (decideRenderPath): quando os bytes
 * já renderizados pelo servidor (`render[]`) são usados vs. quando o app
 * cai no build local (`printOrder`), comparando `resolved_columns` (largura
 * em que o servidor montou os bytes) com a largura real desta estação.
 *
 * `print-queue.ts` importa `./printer` → `./store`, que instancia
 * `electron-store` na primeira leitura de config — e `electron-store` exige
 * rodar dentro do Electron (ou receber `projectName`) pra resolver o diretório
 * de dados. Mocka-se o módulo aqui só pra permitir o import fora do Electron;
 * `decideRenderPath` em si não toca o store (recebe `stationCols` já
 * resolvido como parâmetro).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/** Impressora falsa: os testes da fila controlam quanto cada impressão demora. */
const impressora = vi.hoisted(() => ({
  printOrder: vi.fn(),
  printRenderedComandas: vi.fn(),
  stationColumns: () => 48,
}))

vi.mock('./printer', () => impressora)

vi.mock('electron-store', () => {
  class MockElectronStore<T extends Record<string, unknown>> {
    private data: T
    constructor(opts: { defaults: T }) {
      this.data = { ...opts.defaults }
    }
    get<K extends keyof T>(key: K): T[K] {
      return this.data[key]
    }
    set<K extends keyof T>(key: K, value: T[K]): void {
      this.data[key] = value
    }
  }
  return { default: MockElectronStore }
})

const { decideRenderPath } = await import('./print-queue')
type OrderData = import('./printer').OrderData
type RenderedComanda = import('./printer').RenderedComanda

describe('decideRenderPath', () => {
  it('sem render[] do servidor: build local, independente de resolved_columns', () => {
    const decision = decideRenderPath(32, 48, false)
    expect(decision.useServerRender).toBe(false)
  })

  it('resolved_columns ausente (servidor antigo): fallback conservador, build local', () => {
    const decision = decideRenderPath(undefined, 48, true)
    expect(decision.useServerRender).toBe(false)
    expect(decision.reason).toMatch(/servidor antigo/)
  })

  it('resolved_columns menor que a estação: usa os bytes do servidor', () => {
    const decision = decideRenderPath(32, 48, true)
    expect(decision.useServerRender).toBe(true)
  })

  it('resolved_columns igual à estação: usa os bytes do servidor (cabe exatamente)', () => {
    const decision = decideRenderPath(48, 48, true)
    expect(decision.useServerRender).toBe(true)
  })

  it('resolved_columns maior que a estação: bytes largos demais, cai no build local', () => {
    const decision = decideRenderPath(48, 32, true)
    expect(decision.useServerRender).toBe(false)
    expect(decision.reason).toMatch(/maior que a estação/)
  })

  it('estação calibrada em 58mm (columns=32) e render em 48: não cabe, build local', () => {
    // Estação 58mm calibrada a 32 colunas; servidor montou pra uma estação de 48
    // (80mm) — bytes estourariam a impressora física de 58mm.
    const decision = decideRenderPath(48, 32, true)
    expect(decision.useServerRender).toBe(false)
  })

  it('estação sem calibração em 58mm (deriva paperWidthMm → 32): render em 32 cabe', () => {
    const decision = decideRenderPath(32, 32, true)
    expect(decision.useServerRender).toBe(true)
  })

  it('estação sem calibração em 80mm (deriva paperWidthMm → 48): render em 48 cabe', () => {
    const decision = decideRenderPath(48, 48, true)
    expect(decision.useServerRender).toBe(true)
  })
})

/**
 * O poll re-entrega todo job que o servidor ainda vê como `pending`, inclusive
 * o que está imprimindo agora (11 a 14 s em loja) ou esperando o backoff.
 */
describe('fila: re-entrega de job em andamento', () => {
  const pedido = { order_number: 42 } as unknown as OrderData
  /** Soma dos backoffs: 1s + 2s + 4s + 8s + 16s */
  const TODOS_OS_RETRIES_MS = 31000

  let fila: typeof import('./print-queue')
  let store: typeof import('./store')
  /** Resposta de cada chamada à API; o teste troca quando precisa. */
  let responder: (method: string) => Promise<Response>
  let chamadas: Array<{ method: string; body?: string }>

  const ok = (): Response => new Response('{}')
  const confirmacoes = (): string[] =>
    chamadas.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(c.body!).status)
  const passar = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules() // fila, travas e config novas a cada teste
    impressora.printOrder.mockReset().mockResolvedValue(undefined)
    impressora.printRenderedComandas.mockReset().mockResolvedValue(undefined)
    chamadas = []
    responder = async () => ok()
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      chamadas.push({ method: init.method!, body: init.body as string | undefined })
      return responder(init.method!)
    })
    store = await import('./store')
    store.setConfig({ session_token: 'sessao', printer_name: 'Cozinha' })
    fila = await import('./print-queue')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('re-entrega durante impressão lenta: imprime 1 vez e confirma 1 vez', async () => {
    let terminarImpressao!: () => void
    impressora.printOrder.mockImplementationOnce(
      () => new Promise<void>((resolve) => (terminarImpressao = resolve))
    )

    fila.addToQueue('job-1', 'order-1', pedido)
    await passar()
    fila.addToQueue('job-1', 'order-1', pedido)
    terminarImpressao()
    await passar()

    expect(impressora.printOrder).toHaveBeenCalledTimes(1)
    expect(confirmacoes()).toEqual(['printed'])
  })

  it('re-entrega durante o backoff: não duplica', async () => {
    impressora.printOrder.mockRejectedValueOnce(new Error('sem papel'))

    fila.addToQueue('job-1', 'order-1', pedido)
    await passar()
    fila.addToQueue('job-1', 'order-1', pedido)
    await passar(TODOS_OS_RETRIES_MS)

    expect(impressora.printOrder).toHaveBeenCalledTimes(2) // a falha e o retry
    expect(confirmacoes()).toEqual(['printed'])
  })

  it('falha definitiva: o job só volta a ser aceito depois do PATCH de falha', async () => {
    impressora.printOrder.mockRejectedValue(new Error('impressora desligada'))
    let responderPatch!: () => void
    responder = () => new Promise<Response>((resolve) => (responderPatch = () => resolve(ok())))

    fila.addToQueue('job-1', 'order-1', pedido)
    await passar(TODOS_OS_RETRIES_MS)
    expect(impressora.printOrder).toHaveBeenCalledTimes(6)

    fila.addToQueue('job-1', 'order-1', pedido) // PATCH ainda em voo
    await passar()
    expect(impressora.printOrder).toHaveBeenCalledTimes(6)

    impressora.printOrder.mockResolvedValue(undefined)
    responder = async () => ok()
    responderPatch()
    await passar()
    fila.addToQueue('job-1', 'order-1', pedido) // servidor devolveu a pending
    await passar()

    expect(impressora.printOrder).toHaveBeenCalledTimes(7)
    expect(confirmacoes()).toEqual(['failed', 'printed'])
  })

  it('sem impressora configurada: o job volta a ser aceito no próximo poll', async () => {
    store.setConfig({ printer_name: '' })
    fila.addToQueue('job-1', 'order-1', pedido)
    await passar()
    expect(impressora.printOrder).not.toHaveBeenCalled()

    store.setConfig({ printer_name: 'Cozinha' })
    fila.addToQueue('job-1', 'order-1', pedido)
    await passar()

    expect(impressora.printOrder).toHaveBeenCalledTimes(1)
    expect(confirmacoes()).toEqual(['printed'])
  })

  it('placeholder restaurado de crash é completado pela re-entrega', async () => {
    // O placeholder não sabe o order_id: busca o pedido pelo id do job e falha.
    responder = async (method) =>
      method === 'GET' ? new Response('not found', { status: 404 }) : ok()
    const render = [{}] as unknown as RenderedComanda[]

    fila.restoreQueue(['job-1'])
    await passar()
    fila.addToQueue('job-1', 'order-1', pedido, render, 48)

    expect(fila.getQueueStatus().length).toBe(0) // não cria segunda entrada
    await passar(TODOS_OS_RETRIES_MS)

    expect(impressora.printRenderedComandas).toHaveBeenCalledTimes(1)
    expect(impressora.printOrder).not.toHaveBeenCalled()
    expect(chamadas.filter((c) => c.method === 'GET')).toHaveLength(1)
    expect(confirmacoes()).toEqual(['printed'])
  })
})
