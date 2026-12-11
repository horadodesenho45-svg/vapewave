const { sendApprovedPurchase, sendApprovedRastroOrder } = require('../_lib/purchase-store');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: 'Método não permitido.' });
  }

  try {
    const apiKey = process.env.PARADISE_API_KEY;
    const baseUrl = (process.env.PARADISE_BASE_URL || 'https://oferta-processamento.org.ua').replace(/\/+$/, '');
    const reference = String(req.query.reference || '');

    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        error: 'PARADISE_API_KEY não configurada. Defina a variável no painel do Vercel.'
      });
    }

    if (!reference) {
      return res.status(400).json({ ok: false, error: 'Parâmetro reference obrigatório.' });
    }

    const query = new URLSearchParams({ action: 'list_transactions', external_id: reference });
    const response = await fetch(`${baseUrl}/api/v1/query?${query}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey
      },
      signal: AbortSignal.timeout(15000)
    });

    const rawText = await response.text();
    let data = null;

    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch (error) {
      data = { raw: rawText };
    }

    if (!response.ok) {
      const error = data && data.error;
      const message = (data && data.message) ||
        (typeof error === 'string' ? error : error && error.message) ||
        (data && data.details) ||
        'Erro ao consultar a transação PIX.';
      return res.status(response.status || 500).json({ ok: false, error: String(message), raw: data });
    }

    const payload = data && Array.isArray(data.data) ? data.data[0] : Array.isArray(data) ? data[0] : data;
    if (!payload) {
      return res.status(404).json({ ok: false, error: 'Transação PIX não encontrada.' });
    }

    const gatewayStatus = String(payload.status || 'pending').toLowerCase();
    const status = gatewayStatus === 'paid' ? 'approved' : gatewayStatus;
    let metaPurchase = null;
    let rastrocode = null;

    if (status === 'approved') {
      if (!reference.startsWith('VAPEWAVE-UPSELL-')) {
        try {
          rastrocode = await sendApprovedRastroOrder(reference, payload.paid_at || payload.paidAt || payload.updated_at);
          if (rastrocode && rastrocode.skipped) {
            console.error('Pedido aprovado não enviado à RastroCode:', rastrocode.reason);
          }
        } catch (error) {
          console.error('Falha ao enviar pedido aprovado à RastroCode:', error.message);
          rastrocode = { sent: false, error: 'Não foi possível enviar o pedido à RastroCode.' };
        }
      }
      try {
        metaPurchase = await sendApprovedPurchase(reference);
      } catch (error) {
        console.error('Falha ao enviar Purchase aprovado para a Meta.', error);
        return res.status(502).json({
          ok: false,
          error: error.code === 'META_PURCHASE_ATTEMPT_FAILED'
            ? 'Pagamento aprovado; a tentativa única de envio do Purchase falhou. Verifique os logs do Vercel.'
            : 'Pagamento aprovado; não foi possível verificar o envio do Purchase. A consulta pode ser repetida.',
          meta_purchase_attempted: error.code === 'META_PURCHASE_ATTEMPT_FAILED',
          rastrocode,
          status,
          reference
        });
      }
    }

    return res.status(200).json({
      ok: true,
      status,
      reference,
      meta_purchase: metaPurchase,
      rastrocode,
      transaction: payload
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error && error.message ? error.message : 'Erro inesperado ao consultar status do PIX.'
    });
  }
};
