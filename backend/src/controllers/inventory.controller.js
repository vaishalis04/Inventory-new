const { Op, fn, col } = require('sequelize');
const db = require('../models');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const inv = require('../services/inventory.service');
const edit = require('../services/inventoryEdit.service');
const qr = require('../services/qr.service');
const printSvc = require('../services/print.service');
const { paginate } = require('../utils/helpers');

// "Generate" button: save material + box(es), return both QR codes, auto print if a printer exists.
exports.receive = asyncHandler(async (req, res) => {
  const result = await inv.receive(req.user, req.body);
  const opt = req.body.print || {};
  const doPrint = opt.enabled !== false;
  const boxes = [];
  const jobs = [];
  for (const box of result.boxes) {
    const units = result.units_by_box[box.id] || [];
    boxes.push({ ...box.toJSON(), qr: { code: box.code, image: await qr.toDataUrl(box.code) }, units: units.map((u) => ({ ...u.toJSON(), qr: { code: u.code, image: null } })) });
    if (doPrint) jobs.push(await printSvc.createJob({ user: req.user, printerId: opt.printer_id, warehouseId: Number(req.body.warehouse_id), box, item: result.item, units: opt.print_item_labels === false ? [] : units, itemLabelCount: opt.print_item_labels === false ? 0 : units.length }));
  }
  const looseUnits = result.loose_units || [];
  const looseOut = await Promise.all(looseUnits.map(async (u) => ({ ...u.toJSON(), qr: { code: u.code, image: await qr.toDataUrl(u.code) } })));
  if (doPrint && looseUnits.length && opt.print_item_labels !== false) jobs.push(await printSvc.createJob({ user: req.user, printerId: opt.printer_id, warehouseId: Number(req.body.warehouse_id), item: result.item, units: looseUnits, itemLabelCount: looseUnits.length, includeBoxLabel: false }));
  res.status(201).json({ success: true, data: { item: result.item, item_qr: { code: result.item.qr_code, image: await qr.toDataUrl(result.item.qr_code) }, boxes, units: [...Object.values(result.units_by_box).flat().map((u) => ({ ...u.toJSON(), qr: { code: u.code, image: null } })), ...looseOut], loose_quantity: result.loose_quantity, print_jobs: jobs.map((j) => ({ id: j.id, status: j.status, total_labels: j.total_labels, error: j.error, sheet_url: j.status === 'PRINTED' ? null : `/api/print/jobs/${j.id}/sheet` })) } });
});

exports.stock = asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const where = { company_id: req.user.company_id };
  if (req.query.warehouse_id) where.warehouse_id = req.query.warehouse_id;
  if (req.query.item_id) where.item_id = req.query.item_id;
  const itemWhere = {};
  if (req.query.q) {
    const like = { [Op.like]: `%${req.query.q}%` };
    itemWhere[Op.or] = [{ name: like }, { sku: like }, { model: like }, { brand: like }];
  }
  if (req.query.from || req.query.to) {
    where.updatedAt = {};
    if (req.query.from) where.updatedAt[Op.gte] = new Date(req.query.from);
    if (req.query.to) where.updatedAt[Op.lte] = new Date(req.query.to);
  }
  const { rows, count } = await db.Stock.findAndCountAll({
    where, limit, offset, order: [['id', 'DESC']],
    include: [
      { model: db.Item, where: itemWhere, attributes: ['id', 'sku', 'name', 'model', 'brand', 'unit', 'min_stock', 'qr_code'] },
      { model: db.Warehouse, attributes: ['id', 'name', 'code'] },
    ],
  });
  res.json({ success: true, data: rows, meta: { total: count, page, limit } });
});

exports.movements = asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const q = req.query;
  const where = { company_id: req.user.company_id };
  ['warehouse_id', 'item_id', 'type', 'source'].forEach((k) => { if (q[k]) where[k] = q[k]; });
  if (q.box_code) {
    const box = await db.Box.findOne({ where: { code: qr.parseCode(q.box_code), company_id: req.user.company_id } });
    where.box_id = box ? box.id : -1;
  }
  if (q.q && String(q.q).trim()) {
    const like = { [Op.like]: `%${String(q.q).trim()}%` };
    where[Op.or] = [
      { reference: like }, { note: like },
      { '$Item.name$': like }, { '$Item.sku$': like }, { '$Item.model$': like }, { '$Item.brand$': like },
      { '$Box.code$': like },
    ];
  }
  if (q.from || q.to) {
    where.adjustment_date = {};
    if (q.from) where.adjustment_date[Op.gte] = new Date(q.from);
    if (q.to) where.adjustment_date[Op.lte] = new Date(q.to);
  }
  const { rows, count } = await db.StockMovement.findAndCountAll({
    where, limit, offset, order: [['id', 'DESC']],
    include: [
      { model: db.Item, attributes: ['id', 'name', 'sku'] },
      { model: db.Warehouse, attributes: ['id', 'name'] },
      { model: db.Box, attributes: ['id', 'code', 'received_at'] },
      { model: db.User, attributes: ['id', 'name'] },
    ],
  });

  // "Created At" in the Movements table = when the item was originally received into stock.
  //   receive entry        -> its own creation time
  //   single piece scan    -> the piece's received_at
  //   box movement         -> the box's received_at
  //   anything else        -> the item's first receive entry, else the record's own creation time
  // It never changes when a movement is edited (updatedAt is what moves).
  const companyId = req.user.company_id;
  const unitCodes = [...new Set(rows.filter((m) => m.source === 'SCAN' && m.reference).map((m) => m.reference))];
  const unitRows = unitCodes.length
    ? await db.InventoryUnit.findAll({ where: { company_id: companyId, code: { [Op.in]: unitCodes } }, attributes: ['code', 'received_at'], raw: true })
    : [];
  const asDate = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; };
  const unitReceived = new Map(unitRows.map((u) => [u.code, asDate(u.received_at)]));
  const itemIds = [...new Set(rows.map((m) => m.item_id))];
  const firstRows = itemIds.length
    ? await db.StockMovement.findAll({
      where: { company_id: companyId, type: 'IN', source: 'RECEIVE', item_id: { [Op.in]: itemIds } },
      attributes: ['item_id', [db.sequelize.fn('MIN', db.sequelize.col('created_at')), 'first_received']], group: ['item_id'], raw: true,
    })
    : [];
  const itemFirstReceived = new Map(firstRows.map((r) => [r.item_id, asDate(r.first_received)]));

  const data = rows.map((m) => {
    const json = m.toJSON();
    const receivedAt = (m.type === 'IN' && m.source === 'RECEIVE' ? m.createdAt : null)
      || (m.source === 'SCAN' ? unitReceived.get(m.reference) : null)
      || m.Box?.received_at
      || itemFirstReceived.get(m.item_id)
      || m.createdAt;
    const out = {};
    Object.keys(json).forEach((k) => { if (k === 'createdAt') out.received_at = receivedAt; out[k] = json[k]; });
    if (!('received_at' in out)) out.received_at = receivedAt;
    return out;
  });
  res.json({ success: true, data, meta: { total: count, page, limit } });
});

/**
 * Every individual piece (serial number / barcode) of an item, optionally for one warehouse.
 * Filters: item_id, warehouse_id, status (AVAILABLE | ISSUED | DAMAGED | LOST), q (serial contains).
 * meta.summary = count per status for the item/warehouse (ignores status and q) so the UI can show totals.
 */
exports.units = asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const q = req.query;
  const base = { company_id: req.user.company_id };
  if (q.item_id) base.item_id = q.item_id;
  if (q.warehouse_id) base.warehouse_id = q.warehouse_id;
  const where = { ...base };
  if (q.status) where.status = String(q.status).toUpperCase();
  if (q.q && String(q.q).trim()) where.code = { [Op.like]: `%${String(q.q).trim()}%` };

  const [{ rows, count }, grouped] = await Promise.all([
    db.InventoryUnit.findAndCountAll({
      where, limit, offset, order: [['id', 'ASC']],
      attributes: ['id', 'code', 'status', 'box_id', 'received_at', 'note'],
      include: [{ model: db.Box, attributes: ['id', 'code'], required: false }],
    }),
    db.InventoryUnit.findAll({ where: base, attributes: ['status', [fn('COUNT', col('id')), 'n']], group: ['status'], raw: true }),
  ]);
  const summary = { TOTAL: 0, AVAILABLE: 0, ISSUED: 0, DAMAGED: 0, LOST: 0 };
  grouped.forEach((g) => { summary[g.status] = Number(g.n); summary.TOTAL += Number(g.n); });
  res.json({ success: true, data: rows, meta: { total: count, page, limit, summary } });
});

/**
 * Item history: every IN (received), OUT and RE-IN (scanned back in, with the reason) plus adjustments and
 * transfers, with filters, search and totals for the whole filtered result.
 *   IN    = received stock            (type IN, source RECEIVE)
 *   RE-IN = put back in / returned    (type IN, any other source, e.g. scanned back in)
 */
const EVENT_WHERE = {
  IN: { type: 'IN', source: 'RECEIVE' },
  REIN: { type: 'IN', source: { [Op.ne]: 'RECEIVE' } },
  OUT: { type: 'OUT' },
  ADJUST: { type: 'ADJUST' },
  TRANSFER: { type: { [Op.in]: ['TRANSFER_IN', 'TRANSFER_OUT'] } },
};
const eventOf = (m) => {
  if (m.type === 'IN') return m.source === 'RECEIVE' ? 'IN' : 'REIN';
  if (m.type === 'OUT') return 'OUT';
  if (m.type === 'ADJUST') return 'ADJUST';
  return 'TRANSFER';
};

/**
 * History ordering + running balance.
 *
 * The Scan page stamps a movement with the date the user picked plus the clock time of when it was
 * recorded, so a back-dated entry can get a time EARLIER than an entry that was really recorded
 * before it on the same day (e.g. a re-in recorded at 1:26 pm for 30/11 sits "before" an out
 * recorded at 7:41 pm on 30/11). Sorting by the raw timestamp then showed the OUT on top, with
 * balance 0, even though the item is back in stock.
 *
 * So History sorts by the DAY of the movement, and inside a day by the order it was recorded (id).
 * "Balance after" is then worked out along exactly that order and anchored to the real current
 * stock, so every row is the previous row plus its own In/Out, and the newest row always equals
 * today's stock. The originally stored value is kept as recorded_balance_after.
 *
 * Day boundaries use HISTORY_UTC_OFFSET_MINUTES (default 330 = India, UTC+05:30).
 */
const HISTORY_DAY_OFFSET_MIN = (() => {
  const n = Number(process.env.HISTORY_UTC_OFFSET_MINUTES);
  return Number.isFinite(n) ? Math.trunc(n) : 330;
})();
const HISTORY_DAY_SQL = (() => {
  const off = HISTORY_DAY_OFFSET_MIN;
  const when = 'COALESCE(`StockMovement`.`adjustment_date`, `StockMovement`.`created_at`)';
  return db.sequelize.getDialect() === 'sqlite'
    ? `date(${when}, '${off < 0 ? '-' : '+'}${Math.abs(off)} minutes')`
    : `DATE(DATE_ADD(${when}, INTERVAL ${off} MINUTE))`;
})();
const historyDayKey = (m) => {
  const d = m.adjustment_date || m.createdAt;
  const t = d ? new Date(d).getTime() : 0;
  return Math.floor((t + HISTORY_DAY_OFFSET_MIN * 60000) / 86400000);
};
/** movement id -> balance after it, for every (warehouse, item) ledger in `pairs` ("wh:item"). */
async function historyBalances(companyId, pairs) {
  const byId = new Map();
  await Promise.all([...pairs].map(async (key) => {
    const [warehouseId, itemId] = key.split(':').map(Number);
    const where = { company_id: companyId, warehouse_id: warehouseId, item_id: itemId };
    const [moves, stock] = await Promise.all([
      db.StockMovement.findAll({ where, attributes: ['id', 'change', 'adjustment_date', 'createdAt'], raw: true }),
      db.Stock.findOne({ where, attributes: ['quantity'], raw: true }),
    ]);
    if (!stock) return; // no stock record: keep the stored balances
    moves.sort((a, b) => historyDayKey(a) - historyDayKey(b) || a.id - b.id);
    const computed = [];
    let balance = Number(stock.quantity);
    for (let i = moves.length - 1; i >= 0; i -= 1) {
      computed.push([moves[i].id, balance]);
      balance -= Number(moves[i].change);
    }
    // If the dates make the chain impossible (a negative balance anywhere, e.g. something dated
    // before the item was received), don't show invented numbers: keep the stored balances.
    if (balance < 0 || computed.some(([, b]) => b < 0)) return;
    computed.forEach(([id, b]) => byId.set(id, b));
  }));
  return byId;
}

exports.history = asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const q = req.query;
  const companyId = req.user.company_id;
  const where = { company_id: companyId };
  ['warehouse_id', 'item_id'].forEach((k) => { if (q[k]) where[k] = q[k]; });
  const and = [];
  if (q.event && EVENT_WHERE[q.event]) and.push(EVENT_WHERE[q.event]);
  if (q.q && String(q.q).trim()) {
    const like = { [Op.like]: `%${String(q.q).trim()}%` };
    and.push({
      [Op.or]: [
        { reference: like }, { note: like },
        { '$Item.name$': like }, { '$Item.sku$': like }, { '$Item.model$': like }, { '$Item.brand$': like },
        { '$Box.code$': like }, { '$User.name$': like },
      ],
    });
  }
  if (and.length) where[Op.and] = and;
  if (q.from || q.to) {
    where.adjustment_date = {};
    if (q.from) where.adjustment_date[Op.gte] = new Date(q.from);
    if (q.to) where.adjustment_date[Op.lte] = new Date(q.to);
  }
  const include = [
    { model: db.Item, attributes: ['id', 'name', 'sku', 'model', 'brand'] },
    { model: db.Warehouse, attributes: ['id', 'name'] },
    { model: db.Box, attributes: ['id', 'code'] },
    { model: db.User, attributes: ['id', 'name'] },
  ];
  const { rows, count } = await db.StockMovement.findAndCountAll({
    where, limit, offset, include, order: [[db.sequelize.literal(HISTORY_DAY_SQL), 'DESC'], ['id', 'DESC']],
  });

  // totals for the WHOLE filtered history (not just this page)
  const grouped = await db.StockMovement.findAll({
    where,
    attributes: ['type', 'source', [fn('COUNT', col('StockMovement.id')), 'entries'], [fn('SUM', col('StockMovement.change')), 'qty']],
    include: include.map((i) => ({ model: i.model, attributes: [] })),
    group: ['StockMovement.type', 'StockMovement.source'],
    raw: true,
  });
  const summary = { entries: 0, received: 0, issued: 0, returned: 0, adjusted: 0, transferred_in: 0, transferred_out: 0, current_stock: null };
  grouped.forEach((g) => {
    const qty = Number(g.qty) || 0;
    summary.entries += Number(g.entries) || 0;
    if (g.type === 'IN') { if (g.source === 'RECEIVE') summary.received += qty; else summary.returned += qty; }
    else if (g.type === 'OUT') summary.issued += -qty;
    else if (g.type === 'ADJUST') summary.adjusted += qty;
    else if (g.type === 'TRANSFER_IN') summary.transferred_in += qty;
    else if (g.type === 'TRANSFER_OUT') summary.transferred_out += -qty;
  });
  if (q.item_id) {
    const stockWhere = { company_id: companyId, item_id: q.item_id };
    if (q.warehouse_id) stockWhere.warehouse_id = q.warehouse_id;
    summary.current_stock = Number(await db.Stock.sum('quantity', { where: stockWhere })) || 0;
  }

  const balances = await historyBalances(companyId, new Set(rows.map((m) => `${m.warehouse_id}:${m.item_id}`)));

  res.json({
    success: true,
    data: rows.map((m) => {
      const json = m.toJSON();
      const live = balances.get(m.id);
      return {
        ...json,
        event: eventOf(m),
        balance_after: live === undefined ? json.balance_after : live,
        recorded_balance_after: json.balance_after,
      };
    }),
    meta: { total: count, page, limit },
    summary,
  });
});

exports.transfer = asyncHandler(async (req, res) => {
  const b = req.body;
  if (!b.box_code && (!b.from_warehouse_id || !b.quantity || !b.item_id)) {
    throw new ApiError(422, 'Provide box_code, or item_id + from_warehouse_id + quantity');
  }
  const data = await inv.transfer({
    companyId: req.user.company_id, userId: req.user.id, toWarehouseId: b.to_warehouse_id,
    boxCode: b.box_code ? qr.parseCode(b.box_code) : null,
    itemId: b.item_id, fromWarehouseId: b.from_warehouse_id, quantity: b.quantity, note: b.note,
  });
  res.json({ success: true, data });
});

exports.count = asyncHandler(async (req, res) => {
  const b = req.body;
  const data = await inv.adjustCount({
    companyId: req.user.company_id, userId: req.user.id, warehouseId: b.warehouse_id, itemId: b.item_id,
    countedQuantity: b.counted_quantity, note: b.note,
  });
  res.json({ success: true, data });
});

exports.lowStock = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await inv.lowStock(req.user.company_id) });
});

// Edit a movement: quantity / note / reference. Stock, box, units and later balances follow automatically.
exports.updateMovement = asyncHandler(async (req, res) => {
  const data = await edit.editMovement(req.user, Number(req.params.id), req.body);
  res.json({ success: true, message: data.changed ? 'Movement updated' : 'Nothing to change', data });
});

// Delete a movement and reverse its effect everywhere.
exports.removeMovement = asyncHandler(async (req, res) => {
  const data = await edit.deleteMovement(req.user, Number(req.params.id));
  res.json({ success: true, message: 'Movement deleted and its effect reversed', data });
});

// Delete a stock record together with its boxes, units and movements.
exports.removeStock = asyncHandler(async (req, res) => {
  const data = await edit.deleteStock(req.user, Number(req.params.id));
  res.json({ success: true, message: 'Stock record deleted together with its movements', data });
});