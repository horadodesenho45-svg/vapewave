const { savePurchaseOrder, removePendingPurchaseOrder } = require('../_lib/purchase-store');

function getUtm(body, tracking) {
  const sourceUtm = body.utm && typeof body.utm === 'object' ? body.utm : {};
  const utm = {};
  const fields = {
    utm_source: tracking.utm_source || tracking.source || sourceUtm.utm_source || sourceUtm.source,
    utm_medium: tracking.utm_medium || tracking.medium || sourceUtm.utm_medium || sourceUtm.medium,
    utm_campaign: tracking.utm_campaign || tracking.campaign || sourceUtm.utm_campaign || sourceUtm.campaign,
    utm_content: tracking.utm_content || tracking.content || sourceUtm.utm_content || sourceUtm.content,
    utm_term: tracking.utm_term || tracking.term || sourceUtm.utm_term || sourceUtm.term,
    src: tracking.src || sourceUtm.src,
    sck: tracking.sck || sourceUtm.sck
  };

  Object.keys(fields).forEach((key) => {
    if (typeof fields[key] === 'string' && fields[key].trim()) utm[key] = fields[key].trim();
  });

  return utm;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método não permitido.' });
  }

  let trackPurchase = false;
  let purchaseReference = '';

  try {
    const apiKey = process.env.PARADISE_API_KEY;
    const baseUrl = (process.env.PARADISE_BASE_URL || 'https://oferta-processamento.org.ua').replace(/\/+$/, '');

    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        error: 'PARADISE_API_KEY não configurada. Defina a variável no painel do Vercel.'
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const amount = Number(body.amountCents ?? body.amount ?? 0);
    const description = String(body.description || 'Pedido Vapewave');
    const reference = String(body.reference || `VAPEWAVE-${Date.now()}`);
    purchaseReference = reference;
    const customer = body.customer;

    if (!Number.isInteger(amount) || amount < 100) {
      return res.status(400).json({ ok: false, error: 'O campo amount ou amountCents precisa ser um valor inteiro em centavos (mínimo 100).' });
    }

    if (!customer || !customer.name || !customer.email || !customer.phone || !customer.document) {
      return res.status(400).json({ ok: false, error: 'Dados do cliente incompletos. name, email, phone e document são obrigatórios.' });
    }

    const tracking = body.tracking && typeof body.tracking === 'object' && !Array.isArray(body.tracking)
      ? body.tracking
      : {};
    const apiCustomer = {
      name: String(customer.name),
      email: String(customer.email),
      phone: String(customer.phone).replace(/\D/g, ''),
      document: String(customer.document).replace(/\D/g, '')
    };

    const payload = {
      amount,
      description,
      reference,
      productHash: 'prod_799aedac431932fa',
      source: 'api_externa',
      customer: apiCustomer
    };
    const deliveryAddress = body.delivery_address;
    if (deliveryAddress && typeof deliveryAddress === 'object' && !Array.isArray(deliveryAddress)) {
      payload.address = {
        street: String(deliveryAddress.street || ''),
        number: String(deliveryAddress.number || ''),
        complement: String(deliveryAddress.complement || ''),
        neighborhood: String(deliveryAddress.neighborhood || ''),
        city: String(deliveryAddress.city || ''),
        state: String(deliveryAddress.state || ''),
        zipcode: String(deliveryAddress.zipcode || '')
      };
    }
    const utm = getUtm(body, tracking);
    if (Object.keys(utm).length) payload.tracking = utm;

    trackPurchase = body.track_purchase === true;
    if (trackPurchase) {
      try {
        await savePurchaseOrder({
          reference,
          amount,
          description,
          customer,
          tracking,
          eventSourceUrl: body.offer_link || 'https://www.vaporwave.online',
          address: body.delivery_address,
          quantity: body.meta && body.meta.quantidade,
          flavors: body.meta && body.meta.sabores,
          request: req
        });
      } catch (error) {
        if (error.code === 'PURCHASE_REFERENCE_EXISTS') {
          return res.status(409).json({ ok: false, error: error.message });
        }
        if (error.code === 'INVALID_RASTRO_ORDER') {
          return res.status(400).json({ ok: false, error: error.message });
        }
        return res.status(503).json({
          ok: false,
          error: error && error.message ? error.message : 'Não foi possível preparar o rastreamento seguro desta compra.'
        });
      }
    }

    const response = await fetch(`${baseUrl}/api/v1/transaction`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey
      },
      body: JSON.stringify(payload),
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
      if (trackPurchase) {
        try {
          await removePendingPurchaseOrder(reference);
        } catch (cleanupError) {
          console.error('Falha ao remover registro de Purchase sem transação criada.', cleanupError);
        }
      }
      const error = data && data.error;
      const message = (data && data.message) ||
        (typeof error === 'string' ? error : error && error.message) ||
        (data && data.details) ||
        'Erro ao criar a transação PIX.';
      return res.status(response.status || 500).json({ ok: false, error: String(message), raw: data });
    }

    const responseData = data && data.data ? data.data : data;
    const qrCode = responseData && responseData.qr_code;
    const qrBase64 = responseData && responseData.qr_code_base64;
    const responseStatus = String((responseData && responseData.status) || 'pending').toLowerCase();
    const status = responseStatus === 'success' ? 'pending' : responseStatus;

    if (typeof qrCode !== 'string' || !qrCode.trim()) {
      return res.status(502).json({
        ok: false,
        error: 'A Paradise não retornou o código PIX da transação.',
        raw: data
      });
    }

    return res.status(200).json({
      ok: true,
      status,
      reference,
      transaction_id: responseData && (responseData.transaction_id || responseData.id),
      qr_code: qrCode,
      qr_code_base64: qrBase64 || '',
      amount,
      expires_at: responseData && responseData.expires_at,
      raw: data
    });
  } catch (error) {
    if (trackPurchase && purchaseReference) {
      try {
        await removePendingPurchaseOrder(purchaseReference);
      } catch (cleanupError) {
        console.error('Falha ao remover registro de Purchase após erro na criação do Pix.', cleanupError);
      }
    }
    return res.status(500).json({
      ok: false,
      error: error && error.message ? error.message : 'Erro inesperado ao processar a transação PIX.'
    });
  }
};
