const Order = require('../models/Order');
const User = require('../models/User');
const myoperatorService = require('./myoperator.service');
const accountsConfig = require('../config/myoperatorAccounts');

const DEFAULT_ADMIN_ALERT_PHONE = '9098544263';

function _formatIndianNumber(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('en-IN');
}

function _ordinal(n) {
  const v = Number(n) || 1;
  const mod100 = v % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${v}th`;
  switch (v % 10) {
    case 1: return `${v}st`;
    case 2: return `${v}nd`;
    case 3: return `${v}rd`;
    default: return `${v}th`;
  }
}

function _extractSalesDisplay(agent, createdByUser) {
  const target = agent || createdByUser;
  if (!target || typeof target !== 'object') return 'Unassigned';

  const firstName = (target.firstName || '').trim();
  const fullName = `${firstName} ${target.lastName || ''}`.trim() || target.phoneNumber || target.email || 'Agent';
  const email = (target.email || '').toLowerCase();

  // Match pattern like "sales18ebs@gmail.com" -> "18, Govind" or "ebsale08" -> "08, Anshika"
  const numMatch = email.match(/(?:sales|ebsale|essentialsale)(\d+)/i);
  if (numMatch && numMatch[1]) {
    return `${numMatch[1]}, ${firstName || fullName}`;
  }
  return fullName;
}

class OrderAdminWhatsAppService {
  async notifyNewOrder(order) {
    if (!order) return;
    const targetPhone = (process.env.ORDER_ALERT_WHATSAPP_PHONE || DEFAULT_ADMIN_ALERT_PHONE).trim();
    if (!targetPhone) return;

    try {
      const userId = order.user?._id || order.user;
      const [user, createdByUser, orderCount] = await Promise.all([
        userId
          ? User.findById(userId)
              .select('firstName lastName phoneNumber shopName userType businessType assignedAgent')
              .populate('assignedAgent', 'firstName lastName phoneNumber email')
              .lean()
          : null,
        order.createdBy
          ? User.findById(order.createdBy)
              .select('firstName lastName phoneNumber email role')
              .lean()
          : null,
        userId
          ? Order.countDocuments({ user: userId, orderStatus: { $ne: 'Cancelled' } })
          : 1
      ]);

      const addr = order.shippingAddress || {};
      const customerName =
        (addr.name && addr.name.trim()) ||
        (user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() : '') ||
        user?.shopName ||
        'Customer';

      const mobile = (addr.phoneNumber || user?.phoneNumber || '').toString().trim() || '-';

      const addressParts = [
        addr.villageArea,
        addr.addressLine2,
        addr.address2,
        addr.cityTehsil ? `District-${addr.cityTehsil}` : '',
        addr.state ? `State-${addr.state}` : '',
        addr.pincode ? `Pincode-${addr.pincode}` : ''
      ].filter((part) => part && String(part).trim().length > 0);
      const addressLine = addressParts.length > 0 ? addressParts.join(',') : '-';

      const items = Array.isArray(order.items) ? order.items : [];
      const productLines = items.map((item) => {
        const title = (item.title || 'Product').trim();
        const variantStr = (item.variant && item.variant !== 'Standard')
          ? item.variant
          : (item.basePacking || (item.packVolume ? `${item.packVolume}${item.basePackingUnit || ''}` : 'Standard'));
        const qty = Number(item.quantity || 1);
        const unitPrice = Number(item.price || 0);
        const lineTotal = Math.round(unitPrice * qty);
        return `${title} - ${variantStr} x ${qty} Nos @ ${Math.round(unitPrice)} = ${_formatIndianNumber(lineTotal)}`;
      });

      if (Array.isArray(order.freeItems) && order.freeItems.length > 0) {
        order.freeItems.forEach((f) => {
          productLines.push(`${f.name || 'Free Item'} (Free) x ${f.quantity || 1} Nos = 0`);
        });
      }

      const totalAmount = Number(order.totalAmount || 0);
      const payAmount = Number(order.advanceAmount || (order.paymentMethod === 'Online' ? totalAmount : 0));
      const codAmount = Number(order.remainingAmount ?? Math.max(0, totalAmount - payAmount));

      const salesDisplay = _extractSalesDisplay(user?.assignedAgent, createdByUser);
      const customerKind = orderCount <= 1 ? 'New Customer' : 'Repeat Customer';
      const channelType = (user?.userType === 'dealer' || user?.businessType === 'wholesaler' || user?.businessType === 'distributor')
        ? 'B2B'
        : 'B2C';
      const orderSource = (order.source || 'app').trim();
      const shortOrderId = order.orderId || (order._id ? order._id.toString().slice(-6).toUpperCase() : 'ORDER');
      const sanitizeVar = (val) => String(val ?? '-').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim() || '-';

      const orderedItemsStr = productLines
        .map((l, i) => sanitizeVar(`${i + 1}) ${l}`))
        .join('    ◆    ') || '-';

      const paymentSummary = sanitizeVar(
        `Total: ₹${_formatIndianNumber(totalAmount)} | Paid: ₹${_formatIndianNumber(payAmount)} | COD: ₹${_formatIndianNumber(codAmount)}`
      );
      const salesAttribution = sanitizeVar(
        `Sales: ${salesDisplay} | ${customerKind} : ${channelType} — ${_ordinal(orderCount)} order [ ${orderSource} ]`
      );

      const v5BodyValues = [
        sanitizeVar(shortOrderId),
        sanitizeVar(customerName),
        sanitizeVar(mobile),
        sanitizeVar(addressLine),
        orderedItemsStr,
        paymentSummary,
        salesAttribution
      ];

      const fromNumber = (process.env.ORDER_ALERT_WA_FROM_NUMBER || '7316917267').trim();
      const mainAcc = accountsConfig.main || {};
      const senderAcc =
        (accountsConfig.agents || []).find((a) => a.whatsappNumber === fromNumber || a.did === fromNumber) ||
        mainAcc;

      const sendWithAcc = (tplName, values, acc) =>
        myoperatorService.sendMessage({
          phone: targetPhone,
          countryCode: '91',
          type: 'template',
          templateName: tplName,
          languageCode: 'en',
          bodyValues: values,
          forceAccount: acc,
          activeWabaPhoneNumberId: acc.wabaPhoneNumberId,
          activeCompanyId: acc.companyId
        });

      const defaultTemplate = process.env.ORDER_ALERT_WA_TEMPLATE || 'new_order_alert_v5';
      const itemCount = productLines.length;
      let res = null;
      let usedTemplate = defaultTemplate;
      let usedFromNumber = senderAcc.whatsappNumber || fromNumber;

      if (!process.env.ORDER_ALERT_WA_TEMPLATE && itemCount >= 2 && itemCount <= 5) {
        const countTemplate = `new_order_alert_${itemCount}items`;
        const countBodyValues = [
          sanitizeVar(shortOrderId),
          sanitizeVar(customerName),
          sanitizeVar(mobile),
          sanitizeVar(addressLine),
          ...productLines.map(sanitizeVar),
          paymentSummary,
          salesAttribution
        ];
        res = await sendWithAcc(countTemplate, countBodyValues, senderAcc);
        if (res) {
          usedTemplate = countTemplate;
        }
      }

      if (!res) {
        res = await sendWithAcc(defaultTemplate, v5BodyValues, senderAcc);
        usedTemplate = defaultTemplate;
      }

      if (!res && defaultTemplate === 'new_order_alert_v5') {
        res = await sendWithAcc('new_order_alert_v3', v5BodyValues, mainAcc);
        usedTemplate = 'new_order_alert_v3 (fallback)';
        usedFromNumber = mainAcc.whatsappNumber || '7316917246';
      }

      console.log(`[OrderAdminWA] ✅ Order ${order.orderId} template (${usedTemplate}) from ${usedFromNumber} alert dispatched to +91${targetPhone}`, res ? '(OK)' : '(empty response)');
      return res;
    } catch (err) {
      console.error(`[OrderAdminWA] ❌ Failed to send order alert for ${order?.orderId}:`, err.response?.data || err.message);
      return null;
    }
  }
}

module.exports = new OrderAdminWhatsAppService();
