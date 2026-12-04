const crypto = require('crypto');
const { savePurchaseOrder, removePendingPurchaseOrder } = require('../_lib/purchase-store');

function getIdempotencyKey(reference) {
  const bytes = crypto.createHash('sha256').update(reference).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getUtm(body, tracking) {
  const sourceUtm = body.utm && typeof body.utm === 'object' ? body.utm : {};
  const utm = {};
  const fields = {
    source: tracking.utm_source || tracking.source || sourceUtm.source,
    medium: tracking.utm_medium || tracking.medium || sourceUtm.medium,
    campaign: tracking.utm_campaign || tracking.campaign || sourceUtm.campaign,
    content: tracking.utm_content || tracking.content || sourceUtm.content,
    term: tracking.utm_term || tracking.term || sourceUtm.term,
    src: tracking.src || sourceUtm.src,
    sck: tracking.sck || sourceUtm.sck
  };

  Object.keys(fields).forEach((key) => {
    if (typeof fields[key] === 'string' && fields[key].trim()) utm[key] = fields[key].trim();
  });

  return utm;
}

function getClientIp(request) {
  const forwardedFor = request.headers['x-forwarded-for'];
  if (forwardedFor) return String(forwardedFor).split(',')[0].trim();
  return request.socket && request.socket.remoteAddress ? request.socket.remoteAddress : '';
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
    const apiKey = process.env.HORIZON_API_KEY;
    const baseUrl = (process.env.HORIZON_BASE_URL || 'https://app.horizonpags.com').replace(/\/+$/, '');

    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        error: 'HORIZON_API_KEY não configurada. Defina a variável no painel do Vercel.'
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
    const clientIp = getClientIp(req);
    if (clientIp) apiCustomer.ip = clientIp;

    const payload = {
      amountCents: amount,
      description,
      externalRef: reference,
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
    if (Object.keys(utm).length) payload.utm = utm;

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

    const response = await fetch(`${baseUrl}/api/v1/transactions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'Idempotency-Key': getIdempotencyKey(reference)
      },
      body: JSON.stringify(payload)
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
    const pix = responseData && responseData.pix;
    const qrCode = pix && pix.code;
    const qrBase64 = pix && pix.qrCodeDataUrl;
    const status = String((responseData && responseData.status) || 'PENDING').toLowerCase();

    if (typeof qrCode !== 'string' || !qrCode.trim()) {
      return res.status(502).json({
        ok: false,
        error: 'A Horizon não retornou o código PIX da transação.',
        raw: data
      });
    }

    return res.status(200).json({
      ok: true,
      status,
      reference,
      transaction_id: responseData && responseData.id,
      qr_code: qrCode || '',
      qr_code_base64: qrBase64 || '',
      amount,
      expires_at: responseData && responseData.expiresAt,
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
