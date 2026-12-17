const Order = require('../models/Order');
const orderService = require('../services/order.service');
const notificationService = require('../services/notification.service');
const auditService = require('../services/audit.service');

exports.initializePayment = async (req, res, next) => {
  try {
    const { paymentMethod, partialPercent, shippingAddress, items, couponCode } = req.body;
    const razorpayOrder = await orderService.initializeRazorpayPayment(
      req.user._id,
      paymentMethod,
      partialPercent,
      shippingAddress,
      items,
      couponCode
    );

    res.json({
      success: true,
      razorpayOrder
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

exports.createOrder = async (req, res, next) => {
  try {
    const {
      paymentMethod,
      shippingAddress,
      razorpayPaymentId,
      razorpayOrderId,
      razorpaySignature,
      advanceAmount,
      remainingAmount,
      items,
      couponCode,
    } = req.body;

    const order = await orderService.createOrderFromCart(
      req.user._id,
      paymentMethod,
      shippingAddress,
      {
        razorpayPaymentId,
        razorpayOrderId,
        razorpaySignature,
        advanceAmount,
        remainingAmount,
        items,
        couponCode,
      }
    );

    // Trigger Notifications Automatically (Non-blocking background task)
    const whatsappAutomationService = require('../services/whatsappAutomation.service');
    const User = require('../models/User');

    User.findById(req.user._id).then(async (user) => {
      if (user) {
        whatsappAutomationService.notifyOrderConfirmation(user, order).catch(err => console.error("WA Confirm Err:", err));
        
        // Notify Admins and Agent of new order
        try {
          const nameStr = (user.firstName || user.lastName)
            ? `${user.firstName || ''} ${user.lastName || ''}`.trim()
            : user.shopName || user.phoneNumber;
          const amountVal = Number(order.total || order.totalAmount || 0);
          const shortOrderId = order.orderId || order._id.toString().substring(0, 6).toUpperCase();
          const orderOptions = {
            type: 'order_placed',
            priority: amountVal >= 50000 ? 'critical' : 'high',
            entityId: order._id.toString(),
            entityType: 'order',
            metadata: {
              orderId: order._id.toString(),
              orderNumber: shortOrderId,
              amount: amountVal,
              customerName: nameStr,
              phoneNumber: user.phoneNumber,
              userId: user._id.toString()
            }
          };

          if (user.assignedAgent) {
            await notificationService.notifyAdminsAndAgent(
              user.assignedAgent,
              'New Order Placed 📦',
              `Order #${shortOrderId} has been placed by ${nameStr} for ₹${amountVal.toLocaleString('en-IN')}.`,
              '/orders',
              orderOptions
            );
          } else {
            await notificationService.notifyAdmins(
              'New Order Placed 📦',
              `Order #${shortOrderId} has been placed by ${nameStr} (Unassigned) for ₹${amountVal.toLocaleString('en-IN')}.`,
              '/orders',
              orderOptions
            );
          }
        } catch (notifErr) {
          console.error("Error sending admin order notification:", notifErr.message);
        }
      }
    });

    notificationService.sendUtilityNotification(
      req.user._id,
      "Order Confirmed! 🎉",
      `Your order #${order._id.toString().substring(0, 6)} has been placed successfully.`,
      "/dashboard"
    ).catch(err => console.error("Error sending order notification in background:", err));

    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(userId);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          agentId: req.user?._id,
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}

    try {
      const { broadcastToRoles } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
    } catch (wsErr) {
      console.error("[WS] Failed to broadcast ORDERS_UPDATE on order creation:", wsErr.message);
    }

    res.status(201).json({
      success: true,
      message: 'Order placed successfully',
      order
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

exports.getMyOrders = async (req, res, next) => {
  try {
    const orders = await orderService.getUserOrders(req.user._id);
    res.json({ success: true, orders });
  } catch (error) {
    console.error('getMyOrders error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
};

exports.getOrderDetails = async (req, res, next) => {
  try {
    // Attempt fast non-blocking background sync without delaying screen render
    try {
      await Promise.race([
        orderService.syncDelhiveryTracking(req.params.id, req.user._id),
        new Promise(resolve => setTimeout(resolve, 800))
      ]);
    } catch (_) {}

    const order = await orderService.getOrderById(req.user._id, req.params.id);
    res.json({ success: true, order });
  } catch (error) {
    res.status(404).json({ success: false, message: error.message });
  }
};

exports.delhiveryWebhook = async (req, res, next) => {
  try {
    // ── Security: verify that this request actually came from Delhivery ──────
    const webhookSecret = process.env.DELHIVERY_WEBHOOK_SECRET;
    if (webhookSecret && !webhookSecret.includes('YOUR_')) {
      const authHeader = req.headers['authorization'] || req.headers['x-delhivery-token'] || req.headers['x-api-key'] || '';
      const receivedToken = authHeader.replace('Token ', '').replace('Bearer ', '').trim();
      if (receivedToken !== webhookSecret) {
        console.warn('[Webhook] Unauthorized Delhivery webhook attempt from:', req.ip);
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
    }

    const body = req.body || {};
    const shipment = body.Shipment || (Array.isArray(body) ? body[0]?.Shipment || body[0] : null) || body;

    const rawStatus = shipment.Status?.Status || shipment.status || shipment.current_status || (typeof shipment.Status === 'string' ? shipment.Status : '') || '';
    const awb = shipment.AWB || shipment.awb || shipment.awb_number || shipment.waybill;
    const orderId = shipment.ReferenceNo || shipment.order_id || shipment.orderId || shipment.ref_id;

    if (!awb && !orderId) {
      return res.status(400).json({ success: false, message: "AWB or Order ID required in webhook payload" });
    }

    let order;
    if (awb) {
      order = await Order.findOne({ awbNumber: awb });
    }
    if (!order && orderId) {
      order = await Order.findOne({ orderId });
    }

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found for given tracking identifier" });
    }

    order.courierStatus = rawStatus;

    const statusLower = rawStatus.toLowerCase();
    if (statusLower.includes('manifested') || statusLower.includes('dispatched') || statusLower.includes('pending')) {
      order.orderStatus = 'Processing';
      if (!order.processingAt) order.processingAt = new Date();
    } else if (statusLower.includes('in transit') || statusLower.includes('in-transit') || statusLower.includes('intransit')) {
      order.orderStatus = 'In-Transit';
      if (!order.inTransitAt) order.inTransitAt = new Date();
    } else if (statusLower.includes('picked up') || statusLower.includes('arrived at hub') || statusLower.includes('reached')) {
      order.orderStatus = 'Shipped';
      if (!order.shippedAt) order.shippedAt = new Date();
    } else if (statusLower.includes('out for delivery')) {
      order.orderStatus = 'Out for Delivery';
      if (!order.outForDeliveryAt) order.outForDeliveryAt = new Date();
    } else if ((statusLower.includes('delivered') || statusLower.includes('successful')) && !statusLower.includes('rto') && !statusLower.includes('undelivered')) {
      order.orderStatus = 'Delivered';
      if (!order.deliveredAt) order.deliveredAt = new Date();
    } else if (statusLower.includes('rto in-transit') || statusLower.includes('rto-in-transit')) {
      order.orderStatus = 'RTO In-Transit';
      if (!order.rtoAt) order.rtoAt = new Date();
    } else if (statusLower.includes('rto delivered')) {
      order.orderStatus = 'RTO Delivered';
      if (!order.rtoAt) order.rtoAt = new Date();
    } else if (statusLower.includes('rto') || statusLower.includes('returned') || statusLower.includes('undelivered')) {
      order.orderStatus = 'RTO';
      if (!order.rtoAt) order.rtoAt = new Date();
    } else if (statusLower.includes('cancelled') || statusLower.includes('canceled')) {
      order.orderStatus = 'Cancelled';
      if (!order.cancelledAt) order.cancelledAt = new Date();
    }

    await order.save();

    // Sync updated order status to Google Sheets (fire-and-forget)
    try {
      const sheetsService = require('../services/sheets.service');
      sheetsService.updateOrderRow(order).catch(err =>
        console.error('[Sheets] Failed to update order row in delhiveryWebhook:', err.message)
      );
    } catch (sheetsErr) {
      console.error('[Sheets] Failed to trigger sheets sync in delhiveryWebhook:', sheetsErr.message);
    }

    // Trigger WhatsApp & Push notifications for milestone changes
    const whatsappAutomationService = require('../services/whatsappAutomation.service');
    const User = require('../models/User');

    if (order.user) {
      User.findById(order.user).then(user => {
        if (!user) return;
        if (order.orderStatus === 'Shipped') whatsappAutomationService.notifyOrderShipped(user, order).catch(() => {});
        else if (order.orderStatus === 'Delivered') whatsappAutomationService.notifyOrderDelivered(user, order).catch(() => {});
      });

      notificationService.sendUtilityNotification(
        order.user,
        `Order Update: ${order.orderStatus} 📦`,
        `Your package tracking status is now: ${order.courierStatus || order.orderStatus}.`,
        `/order_details/${order._id}`
      ).catch(err => console.error("Error sending webhook notification in background:", err));

      // Push real-time update to buyer's open WebSocket connection + Admin Panel
      try {
        const { sendToUser, broadcastToRoles } = require('../services/websocket.service');
        sendToUser(order.user.toString(), {
          type: 'ORDER_STATUS_UPDATE',
          orderId: order._id.toString(),
          orderStatus: order.orderStatus,
          courierStatus: order.courierStatus || null
        });
        broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
      } catch (wsErr) {
        console.error('[WS] Failed to push ORDER_STATUS_UPDATE:', wsErr.message);
      }
    }

    res.json({ success: true, message: "Webhook processed and status synced successfully", orderStatus: order.orderStatus });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.cancelOrder = async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (['Shipped', 'In-Transit', 'In Transit', 'Out for Delivery', 'Delivered', 'RTO', 'RTO In-Transit', 'RTO Delivered', 'Cancelled'].includes(order.orderStatus) || (order.awbNumber && order.awbNumber.trim() !== '')) {
      return res.status(400).json({
        success: false,
        message: "Order has already been dispatched or assigned a tracking ID and cannot be cancelled."
      });
    }

    order.orderStatus = 'Cancelled';
    order.cancelledAt = new Date();
    await order.save();

    // Sync cancelled order status to Google Sheets (fire-and-forget)
    try {
      const sheetsService = require('../services/sheets.service');
      sheetsService.updateOrderRow(order).catch(err =>
        console.error('[Sheets] Failed to update order row in cancelOrder:', err.message)
      );
    } catch (sheetsErr) {
      console.error('[Sheets] Failed to trigger sheets sync in cancelOrder:', sheetsErr.message);
    }

    // Trigger WhatsApp & Push notifications
    const whatsappAutomationService = require('../services/whatsappAutomation.service');
    const User = require('../models/User');
    User.findById(order.user).then(user => {
      if (user) whatsappAutomationService.notifyOrderCancelled(user, order).catch(() => {});
    });

    notificationService.sendUtilityNotification(
      order.user,
      "Order Cancelled ❌",
      `Your order #${order.orderId || order._id.toString().slice(-6).toUpperCase()} has been cancelled successfully.`,
      `/order_details/${order._id}`
    ).catch(err => console.error("Error sending cancellation notification:", err));

    // Notify admins and agent of order cancellation
    try {
      const buyer = await User.findById(req.user._id);
      if (buyer) {
        const nameStr = (buyer.firstName || buyer.lastName)
          ? `${buyer.firstName || ''} ${buyer.lastName || ''}`.trim()
          : buyer.shopName || buyer.phoneNumber;
        
        const orderShortId = order.orderId || order._id.toString().slice(-6).toUpperCase();
        
        if (buyer.assignedAgent) {
          await notificationService.notifyAdminsAndAgent(
            buyer.assignedAgent,
            'Order Cancelled ❌',
            `Order #${orderShortId} has been cancelled by ${nameStr}.`,
            '/orders'
          );
        } else {
          await notificationService.notifyAdmins(
            'Order Cancelled ❌',
            `Order #${orderShortId} has been cancelled by ${nameStr}.`,
            '/orders'
          );
        }
      }
    } catch (notifErr) {
      console.error("Error sending cancellation notification to admin:", notifErr.message);
    }

    try {
      const { broadcastToRoles, sendToUser } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
      // Push real-time cancellation to buyer
      sendToUser(order.user.toString(), {
        type: 'ORDER_STATUS_UPDATE',
        orderId: order._id.toString(),
        orderStatus: 'Cancelled',
        courierStatus: null
      });
    } catch (wsErr) {
      console.error('[WS] Failed to push ORDER_STATUS_UPDATE:', wsErr.message);
    }

    res.json({ success: true, message: "Order cancelled successfully", order });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// --- ADMIN CONTROLLERS ---
exports.getAllOrders = async (req, res, next) => {
  try {
    const filters = {
      status: req.query.status,
      paymentStatus: req.query.paymentStatus,
      userId: req.query.userId || req.query.user || req.query.id,
      startDate: req.query.startDate,
      endDate: req.query.endDate
    };

    console.log(`[AdminOrder] Fetching orders. Query:`, JSON.stringify(req.query), `Filters:`, JSON.stringify(filters));

    if (req.user.role === 'sales') {
      const User = require('../models/User');
      const assignedUsers = await User.find({ assignedAgent: req.user._id }).select('_id');
      const assignedUserIds = assignedUsers.map(u => u._id.toString());

      if (filters.userId) {
        const isAssigned = assignedUserIds.includes(filters.userId.toString());
        if (!isAssigned) {
          const hasCreatedOrder = await Order.exists({ user: filters.userId, createdBy: req.user._id });
          if (!hasCreatedOrder) {
            console.warn(`[AdminOrder] Sales agent ${req.user._id} attempted to access unauthorized userId: ${filters.userId}`);
            return res.json({ success: true, orders: [] });
          }
        }
      } else {
        filters.salesAgentId = req.user._id;
        filters.users = assignedUserIds;
      }
    }
    const orders = await orderService.getAllOrders(filters);
    res.json({ success: true, orders });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.adminUpdateOrderStatus = async (req, res, next) => {
  try {
    const { status, awbNumber, courierName, trackingUrl, paymentStatus } = req.body;
    const { id } = req.params;

    const allowedStatuses = ['Processing', 'Shipped', 'In-Transit', 'In Transit', 'Out for Delivery', 'Delivered', 'Cancelled', 'RTO', 'RTO In-Transit', 'RTO Delivered'];
    if (status && !allowedStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid order status' });
    }

    const oldOrder = await Order.findById(id).lean();
    if (!oldOrder) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (status === 'Cancelled' && oldOrder.awbNumber && oldOrder.awbNumber.trim() !== '') {
      return res.status(400).json({
        success: false,
        message: "Order already has an AWB tracking number assigned and cannot be cancelled."
      });
    }

    const targetStatus = status || oldOrder.orderStatus;
    const order = await orderService.updateOrderStatus(id, targetStatus, awbNumber, courierName, trackingUrl, paymentStatus);

    // Trigger WhatsApp & Push notifications
    const whatsappAutomationService = require('../services/whatsappAutomation.service');
    const User = require('../models/User');

    if (order.user) {
      User.findById(order.user).then(user => {
        if (!user) return;
        if (status === 'Shipped') whatsappAutomationService.notifyOrderShipped(user, order).catch(() => {});
        else if (status === 'Delivered') whatsappAutomationService.notifyOrderDelivered(user, order).catch(() => {});
        else if (status === 'Cancelled') whatsappAutomationService.notifyOrderCancelled(user, order).catch(() => {});
      });

      if (status === 'Cancelled') {
        notificationService.sendUtilityNotification(
          order.user,
          "Order Cancelled ❌",
          `Your order #${order.orderId || order._id.toString().slice(-6).toUpperCase()} has been cancelled by support/admin.`,
          `/order_details/${order._id}`
        ).catch(err => console.error("Error sending cancellation notification:", err));
      }
    }

    // Audit Log: Order Status Updated
    auditService.logAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'ORDER_STATUS_UPDATE',
      targetId: order._id,
      targetModel: 'Order',
      changes: {
        before: { status: oldOrder.orderStatus },
        after: { status: order.orderStatus }
      }
    }, req);

    try {
      const { broadcastToRoles, sendToUser } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
      // Push real-time update to the buyer too
      sendToUser(order.user.toString(), {
        type: 'ORDER_STATUS_UPDATE',
        orderId: order._id.toString(),
        orderStatus: order.orderStatus,
        courierStatus: order.courierStatus || null
      });
    } catch (wsErr) {
      console.error("[WS] Failed to broadcast order update:", wsErr.message);
    }

    res.json({ success: true, message: `Order status updated to ${status}`, order });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.sheetsWebhook = async (req, res, next) => {
  try {
    const { orderId, status, secret, awbNumber, trackingId, courierName, trackingUrl } = req.body;

    const expectedSecret = process.env.SHEETS_WEBHOOK_SECRET || 'default_secret_key_123';
    const clientSecret = req.headers['x-sheets-secret'] || secret || req.query.secret;

    if (clientSecret !== expectedSecret) {
      return res.status(401).json({ success: false, message: 'Unauthorized webhook request' });
    }

    if (!orderId || !status) {
      return res.status(400).json({ success: false, message: 'Missing orderId or status in payload' });
    }

    // Normalize status string (case-insensitive & trimmed)
    const rawStatus = (status || '').toString().trim().toLowerCase();
    const statusMap = {
      'confirmed': 'Processing',
      'processing': 'Processing',
      'pending': 'Processing',
      'booked': 'Processing',
      'shipped': 'Shipped',
      'dispatched': 'Shipped',
      'in-transit': 'In-Transit',
      'in transit': 'In-Transit',
      'intransit': 'In-Transit',
      'out for delivery': 'Out for Delivery',
      'out-for-delivery': 'Out for Delivery',
      'delivered': 'Delivered',
      'delivery': 'Delivered',
      'cancelled': 'Cancelled',
      'canceled': 'Cancelled',
      'rto': 'RTO',
      'rto delivered': 'RTO Delivered',
      'rto in-transit': 'RTO In-Transit',
      'rto-in-transit': 'RTO In-Transit',
      'return': 'RTO',
      'returned': 'RTO',
    };

    const courierStatusDetailMap = {
      'confirmed': 'Confirmed',
      'processing': 'Processing',
      'shipped': 'Shipped',
      'in-transit': 'In-Transit',
      'in transit': 'In-Transit',
      'intransit': 'In-Transit',
      'out for delivery': 'Out for Delivery',
      'delivered': 'Delivered',
      'rto in-transit': 'RTO In-Transit',
      'rto-in-transit': 'RTO In-Transit',
      'rto delivered': 'RTO Delivered',
      'cancelled': 'Cancelled',
    };

    const normalizedStatus = statusMap[rawStatus];
    if (!normalizedStatus) {
      return res.status(400).json({
        success: false,
        message: `Invalid order status: ${status}. Allowed: Confirmed, Processing, Shipped, In-Transit, Out for Delivery, Delivered, RTO In-Transit, RTO Delivered, Cancelled`
      });
    }

    const cleanOrderId = orderId.toString().trim();
    const order = await Order.findOne({ orderId: cleanOrderId });
    if (!order) {
      return res.status(404).json({ success: false, message: `Order not found with orderId: ${cleanOrderId}` });
    }

    let hasChanges = false;

    if (order.orderStatus !== normalizedStatus) {
      order.orderStatus = normalizedStatus;
      if (normalizedStatus === 'Processing' && !order.processingAt) order.processingAt = new Date();
      else if (normalizedStatus === 'Shipped' && !order.shippedAt) order.shippedAt = new Date();
      else if ((normalizedStatus === 'In-Transit' || normalizedStatus === 'In Transit') && !order.inTransitAt) order.inTransitAt = new Date();
      else if (normalizedStatus === 'Out for Delivery' && !order.outForDeliveryAt) order.outForDeliveryAt = new Date();
      else if (normalizedStatus === 'Delivered' && !order.deliveredAt) order.deliveredAt = new Date();
      else if (normalizedStatus === 'Cancelled' && !order.cancelledAt) order.cancelledAt = new Date();
      else if ((normalizedStatus === 'RTO' || normalizedStatus === 'RTO In-Transit' || normalizedStatus === 'RTO Delivered') && !order.rtoAt) order.rtoAt = new Date();
      hasChanges = true;
    }

    const detailCourierStatus = courierStatusDetailMap[rawStatus];
    if (detailCourierStatus && order.courierStatus !== detailCourierStatus) {
      order.courierStatus = detailCourierStatus;
      hasChanges = true;
    }

    const newAwb = (awbNumber || trackingId || '').toString().trim();
    if (newAwb && order.awbNumber !== newAwb) {
      order.awbNumber = newAwb;
      hasChanges = true;
    }

    if (courierName && order.courierName !== courierName) {
      order.courierName = courierName;
      hasChanges = true;
    }

    if (trackingUrl && order.trackingUrl !== trackingUrl) {
      order.trackingUrl = trackingUrl;
      hasChanges = true;
    }

    if (!hasChanges) {
      return res.json({ success: true, message: 'Status already up-to-date', orderStatus: order.orderStatus });
    }

    await order.save();

    // Trigger Notification in background
    notificationService.sendUtilityNotification(
      order.user,
      `Order Status Update: ${normalizedStatus} 📦`,
      `Your order ${order.orderId} status has been updated to ${normalizedStatus} via Google Sheets.`,
      `/order_details/${order._id}`
    ).catch(err => console.error("Error sending order status notification:", err));

    try {
      const { broadcastToRoles, sendToUser } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
      // Push real-time update to the buyer too
      sendToUser(order.user.toString(), {
        type: 'ORDER_STATUS_UPDATE',
        orderId: order._id.toString(),
        orderStatus: order.orderStatus,
        courierStatus: order.courierStatus || null
      });
    } catch (wsErr) {
      console.error("[WS] Failed to broadcast order update from sheets webhook:", wsErr.message);
    }

    res.json({
      success: true,
      message: `Order ${cleanOrderId} updated to ${normalizedStatus} from sheet`,
      orderStatus: normalizedStatus
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.adminSyncSheets = async (req, res, next) => {
  try {
    const sheetsService = require('../services/sheets.service');
    const syncRes = await sheetsService.syncAllOrdersToSheet();
    res.json({ success: true, message: 'All orders synced to Google Sheets successfully', count: syncRes.count });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.razorpayWebhook = async (req, res, next) => {
  try {
    const crypto = require('crypto');
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers['x-razorpay-signature'];

    // Verify webhook signature to ensure it's from Razorpay
    if (webhookSecret && signature) {
      const rawPayload = req.rawBody || JSON.stringify(req.body);
      const shasum = crypto.createHmac('sha256', webhookSecret);
      shasum.update(rawPayload);
      const digest = shasum.digest('hex');

      if (signature !== digest) {
        console.error('[Razorpay Webhook] Signature verification failed');
        return res.status(400).json({ success: false, message: 'Invalid signature' });
      }
    }

    const event = req.body.event;
    const payload = req.body.payload;

    console.log(`[Razorpay Webhook] Received event: ${event}`);

    if (event === 'payment.captured' || event === 'order.paid') {
      const payment = payload.payment.entity;
      const razorpayOrderId = payment.order_id;
      const razorpayPaymentId = payment.id;

      // 1. Check if order already exists
      const existingOrder = await Order.findOne({ razorpayPaymentId });
      if (existingOrder) {
        return res.json({ success: true, message: 'Order already exists' });
      }

      // 2. Look for a CheckoutSession (100% Reliability flow)
      const CheckoutSession = require('../models/CheckoutSession');
      const session = await CheckoutSession.findOne({ razorpayOrderId });

      if (session) {
        console.log(`[Razorpay Webhook] Recovering order from CheckoutSession: ${razorpayOrderId}`);
        await orderService.confirmOrder(session, { razorpayPaymentId });
        try {
          const { broadcastToRoles } = require('../services/websocket.service');
          broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
        } catch (wsErr) {
          console.error("[WS] Failed to broadcast ORDERS_UPDATE on razorpay webhook:", wsErr.message);
        }
        return res.json({ success: true, message: 'Order recovered from session' });
      }

      // 3. Fallback: Try to recover via userId in notes if session/orderId is missing
      const userIdFromNotes = payment.notes ? payment.notes.userId : null;
      if (userIdFromNotes) {
        console.log(`[Razorpay Webhook] No session found, but found userId in notes: ${userIdFromNotes}. Attempting direct cart-to-order recovery.`);
        try {
          const paymentTypeFromNotes = payment.notes?.paymentType;
          const isPartialPayment = paymentTypeFromNotes === 'partial' || (payment.amount / 100) < (payment.notes?.cartTotal ? Number(payment.notes.cartTotal) : Infinity);
          await orderService.createOrderFromCart(
            userIdFromNotes,
            isPartialPayment ? 'Partial' : 'Online',
            null, // Use default address
            {
              razorpayPaymentId,
              razorpayOrderId,
              razorpaySignature: 'recovered_from_webhook_notes',
              advanceAmount: payment.amount / 100,
              isWebhook: true
            }
          );
          return res.json({ success: true, message: 'Order recovered via userId in notes' });
        } catch (recoveryErr) {
          console.error(`[Razorpay Webhook] Recovery via notes failed for user ${userIdFromNotes}:`, recoveryErr.message);
        }
      }

      console.log(`[Razorpay Webhook] No session or userId notes found for ${razorpayOrderId}. Manual verification might be required.`);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('[Razorpay Webhook] Error:', error);
    res.status(500).json({ success: false });
  }
};

// ---------------------------------------------------------------------------
// Admin / Sales – Create order directly from panel (bypasses cart)
// ---------------------------------------------------------------------------
exports.adminCreateOrder = async (req, res, next) => {
  try {
    const {
      userId,
      items,
      shippingAddress,
      paymentMethod,
      paymentId,
      advanceAmount,
      totalAmount,
      discountAmount,    // Captured from frontend
      couponCode,        // Captured from frontend
      freeItems,         // Captured from frontend
      orderStatus,
      paymentStatus,
      salesCouponCode,   // NEW: optional price-override coupon code
    } = req.body;

    // Validate required fields
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items array is required and must not be empty' });
    }
    if (!shippingAddress) {
      return res.status(400).json({ success: false, message: 'shippingAddress is required' });
    }
    if (!paymentMethod) {
      return res.status(400).json({ success: false, message: 'paymentMethod is required' });
    }
    if (!paymentId || paymentId.trim() === '') {
      return res.status(400).json({ success: false, message: 'paymentId (transaction reference) is required' });
    }

    // Idempotency: Check if an order with the exact same paymentId was already created recently (within last 60s)
    const existingPaymentOrder = await Order.findOne({
      user: userId,
      razorpayPaymentId: paymentId.trim(),
      createdAt: { $gte: new Date(Date.now() - 60 * 1000) }
    }).populate('items.product');

    if (existingPaymentOrder) {
      console.warn(`[AdminOrder] Duplicate order submission prevented for paymentId: ${paymentId}`);
      return res.status(200).json({
        success: true,
        message: 'Order already created successfully (duplicate submission intercepted)',
        order: existingPaymentOrder
      });
    }

    // Auto-assign buyer to sales agent if creator is sales and buyer has no agent
    if (req.user.role === 'sales') {
      const User = require('../models/User');
      const buyer = await User.findById(userId);
      if (buyer && !buyer.assignedAgent) {
        buyer.assignedAgent = req.user._id;
        buyer.assignedAt = new Date();
        await buyer.save().catch(e => console.error('[Order] Auto-assign buyer error:', e.message));
      }
    }



    // -----------------------------------------------------------------------
    // Sales coupon: validate and apply price override to the matching variant
    // -----------------------------------------------------------------------
    let appliedSalesCoupon = null;
    let resolvedItems = items.map(i => ({ ...i })); // shallow-copy so we can mutate

    if (salesCouponCode) {
      const SalesAgentCoupon = require('../models/SalesAgentCoupon');
      const Product = require('../models/Product');

      const coupon = await SalesAgentCoupon.findOne({
        code: salesCouponCode.trim().toUpperCase(),
      });

      if (!coupon) {
        return res.status(400).json({ success: false, message: 'Sales coupon not found' });
      }

      // If user is a sales agent, verify they created this coupon
      if (req.user.role === 'sales' && coupon.createdBy.toString() !== req.user._id.toString()) {
        return res.status(403).json({ success: false, message: 'You can only apply coupons created by yourself' });
      }

      if (!coupon.isActive) {
        return res.status(400).json({ success: false, message: 'Sales coupon is inactive' });
      }
      if (coupon.isUsed) {
        return res.status(400).json({
          success: false,
          message: `Sales coupon has already been used in order ${coupon.usedInOrderId}`,
        });
      }
      if (coupon.expiresAt && new Date() > coupon.expiresAt) {
        return res.status(400).json({ success: false, message: 'Sales coupon has expired' });
      }

      // Apply overrides: loop through all target variants in the coupon
      appliedSalesCoupon = coupon;

      for (const ov of coupon.overrides) {
        const variantIdStr = ov.variantId.toString();
        
        // Find product to determine packVolume and if dealerPrice is used
        const product = await Product.findById(ov.productId);
        let packVolume = 1.0;
        let hasDealerPrice = false;
        if (product && product.variants) {
          const variant = product.variants.id(ov.variantId);
          if (variant) {
            packVolume = variant.packVolume || 1.0;
            hasDealerPrice = variant.dealerPrice != null;
          }
        }

        resolvedItems = resolvedItems.map(item => {
          if (item.variantId && item.variantId.toString() === variantIdStr) {
            const finalPrice = hasDealerPrice ? ov.overridePrice : (ov.overridePrice * packVolume);
            return { ...item, price: finalPrice };
          }
          return item;
        });
      }
    }

    // Generate a short unique orderId
    const shortId = `KD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;

    const itemsSubtotal = resolvedItems.reduce((s, i) => s + (i.price * i.quantity), 0);

    // Apply Cart Discount from Sales Coupon if any
    let salesCouponDiscount = 0;
    if (appliedSalesCoupon && appliedSalesCoupon.cartDiscountType && appliedSalesCoupon.cartDiscountType !== 'None') {
      if (appliedSalesCoupon.cartDiscountType === 'Fixed') {
        salesCouponDiscount = appliedSalesCoupon.cartDiscountValue || 0;
      } else if (appliedSalesCoupon.cartDiscountType === 'Percentage') {
        salesCouponDiscount = (itemsSubtotal * (appliedSalesCoupon.cartDiscountValue || 0)) / 100;
      }
    }

    // Fix: totalAmount can be 0 (if coupon covers everything)
    // If totalAmount is provided by admin panel, we trust it as the final value.
    // Otherwise, we calculate it: subtotal - standard discount - sales discount.
    const computed_total = (totalAmount !== undefined && totalAmount !== null)
      ? totalAmount
      : Math.max(0, itemsSubtotal - (discountAmount || 0) - salesCouponDiscount);

    const advance = paymentMethod === 'Partial' ? (advanceAmount || 0) : computed_total;
    const remaining = computed_total - advance;

    // Map FullPayment → Online (same mode, Online is the existing DB enum value)
    const dbPaymentMethod = paymentMethod === 'FullPayment' ? 'Online' : (paymentMethod || 'Online');

    // Look up and snapshot accurate Cost Price (CP) for each item, including custom base packing
    const ProductModel = require('../models/Product');
    const itemsWithCost = await Promise.all(resolvedItems.map(async (i) => {
      let cp = Number(i.costPrice) || 0;
      if (cp <= 0 && i.product) {
        try {
          const prod = await ProductModel.findById(i.product).lean();
          if (prod && prod.variants) {
            const v = prod.variants.find(v => (v._id && v._id.toString() === (i.variantId || '').toString()) || (v.id && v.id.toString() === (i.variantId || '').toString()));
            if (v) {
              if (i.isCustomBasePack && i.packVolume && v.costRate) {
                const rateNum = parseFloat(v.costRate.replace(/[^0-9.]/g, '')) || 0;
                cp = rateNum * i.packVolume;
              } else {
                cp = Number(v.costPrice) || 0;
              }
            }
          }
        } catch (_) {}
      }
      return {
        product: i.product,
        variantId: i.variantId,
        title: i.title || 'Product',
        vendor: i.vendor || undefined,
        technicalName: i.technicalName || undefined,
        image: i.image || undefined,
        quantity: i.quantity,
        price: i.price,
        costPrice: cp,
        variant: i.variant || 'Standard',
        packVolume: i.packVolume,
        basePackingUnit: i.basePackingUnit,
        basePacking: i.basePacking || (i.packVolume ? `${i.packVolume} ${i.basePackingUnit || ''}`.trim() : undefined),
        isCustomBasePack: !!i.isCustomBasePack,
      };
    }));

    // Rapid-fire Idempotency Check: Prevent duplicate order creation within 5 seconds for the same user & amount
    const rapidDuplicateOrder = await Order.findOne({
      user: userId,
      createdBy: req.user._id,
      totalAmount: computed_total,
      createdAt: { $gte: new Date(Date.now() - 5000) }
    }).populate('items.product');

    if (rapidDuplicateOrder) {
      console.warn(`[AdminOrder] Rapid duplicate order creation prevented for userId: ${userId}`);
      return res.status(200).json({
        success: true,
        message: 'Order created successfully',
        order: rapidDuplicateOrder
      });
    }

    const order = await Order.create({
      user: userId,
      createdBy: req.user._id,
      orderId: shortId,
      items: itemsWithCost,
      totalAmount: computed_total,
      discountAmount: (discountAmount || 0) + salesCouponDiscount,
      couponCode: couponCode || (appliedSalesCoupon ? appliedSalesCoupon.code : undefined),
      freeItems: freeItems || [],
      shippingAddress,
      paymentMethod: dbPaymentMethod,
      razorpayPaymentId: paymentId.trim(),   // reuse this field for panel payment refs
      advanceAmount: advance,
      remainingAmount: remaining,
      orderStatus: orderStatus || 'Processing',
      paymentStatus: paymentStatus || (dbPaymentMethod === 'Online' ? 'Paid' : 'Partially Paid'),
      placedAt: req.body.placedAt ? new Date(req.body.placedAt) : new Date(),
      source: req.body.source || 'panel',
      processingAt: new Date(),
    });

    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(userId);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          agentId: req.user?._id,
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}

    try {
      const { broadcastToRoles } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
    } catch (wsErr) {
      console.error("[WS] Failed to broadcast ORDERS_UPDATE on admin order creation:", wsErr.message);
    }

    // Mark the sales coupon as used (non-blocking — don't fail the order if this errors)
    if (appliedSalesCoupon) {
      appliedSalesCoupon.isUsed = true;
      appliedSalesCoupon.usedInOrderId = shortId;
      appliedSalesCoupon.save().catch(err =>
        console.error('Failed to mark sales coupon as used:', err.message)
      );
    }

    // Sync new order to Google Sheets reliably before returning response
    const sheetsService = require('../services/sheets.service');
    try {
      await Promise.race([
        sheetsService.appendOrder(order),
        new Promise(resolve => setTimeout(resolve, 3500))
      ]);
    } catch (sheetErr) {
      console.error('[Sheets] Failed to append new admin-created order:', sheetErr.message);
    }

    // Non-blocking notification to dealer (WhatsApp & Push) and Admin Order Alert (+91 9098544263)
    const whatsappAutomationService = require('../services/whatsappAutomation.service');
    const orderAdminWhatsappService = require('../services/orderAdminWhatsapp.service');
    const User = require('../models/User');
    User.findById(userId).then(user => {
      if (user) whatsappAutomationService.notifyOrderConfirmation(user, order).catch(err => console.error("WA Admin Order Err:", err));
    });
    orderAdminWhatsappService.notifyNewOrder(order).catch(err => console.error("WA Admin Alert Err:", err));

    notificationService.sendUtilityNotification(
      userId,
      'Order Placed by Sales Agent 🎉',
      `Your order #${shortId} has been placed. Total: ₹${computed_total}.`,
      `/order_details/${order._id}`
    ).catch(err => console.error('Admin create order notification error:', err));

    // Audit Log: Order Created by Admin/Sales
    auditService.logAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'ADMIN_ORDER_CREATED',
      targetId: order._id,
      targetModel: 'Order',
      changes: { after: order }
    }, req);

    res.status(201).json({ success: true, message: 'Order created successfully', order });
  } catch (error) {
    console.error('adminCreateOrder error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.adminSyncDeliveryStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const order = await orderService.syncDelhiveryTracking(id);
    res.json({ success: true, message: 'Delivery tracking synced successfully', order });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.cronSyncOrders = async (req, res, next) => {
  try {
    const cronService = require('../services/cron.service');
    await cronService.runOrderSync();
    res.json({ success: true, message: 'Automated order sync completed' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};


exports.adminUpdateOrderDate = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { placedAt } = req.body;
    if (!placedAt) {
      return res.status(400).json({ success: false, message: "placedAt is required" });
    }
    const targetDate = new Date(placedAt);
    if (isNaN(targetDate.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid date format" });
    }

    const order = await Order.findByIdAndUpdate(
      id,
      { placedAt: targetDate, createdAt: targetDate },
      { new: true }
    ).populate("user");

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    try {
      const { broadcastToRoles } = require("../services/websocket.service");
      broadcastToRoles(["admin", "sales"], { type: "ORDERS_UPDATE" });
    } catch (wsErr) {
      console.error("[WS] Failed to broadcast ORDERS_UPDATE on order date change:", wsErr.message);
    }

    // Sync updated date to Google Sheets (fire-and-forget)
    try {
      const sheetsService = require('../services/sheets.service');
      sheetsService.updateOrderRow(order).catch(err =>
        console.error('[Sheets] Failed to update order row on date change:', err.message)
      );
    } catch (_) {}

    res.json({ success: true, message: "Order date updated successfully", order });
  } catch (error) {
    console.error("adminUpdateOrderDate error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.adminUpdateOrderItems = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { items } = req.body;

    if (!items || !Array.isArray(items)) {
      return res.status(400).json({ success: false, message: 'items array is required' });
    }

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Map and update items (preserving fields and updating costPrice)
    order.items = items.map(item => ({
      product: item.product,
      variantId: item.variantId,
      title: item.title,
      vendor: item.vendor,
      technicalName: item.technicalName,
      image: item.image,
      quantity: item.quantity,
      price: item.price,
      costPrice: Number(item.costPrice) || 0,
      variant: item.variant || 'Standard',
      packVolume: item.packVolume,
      basePackingUnit: item.basePackingUnit,
      basePacking: item.basePacking,
      isCustomBasePack: !!item.isCustomBasePack,
      isCustomPrice: !!item.isCustomPrice,
      originalPrice: item.originalPrice,
    }));

    await order.save();

    // Populate user and items.product for returning full object
    const populatedOrder = await Order.findById(id).populate('user').populate('items.product');

    // Audit Log: Order Items/CP Updated by Admin
    auditService.logAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'ADMIN_ORDER_ITEMS_UPDATE',
      targetId: order._id,
      targetModel: 'Order',
      changes: {
        itemsCount: items.length
      }
    }, req);

    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(userId);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          agentId: req.user?._id,
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}

    try {
      const { broadcastToRoles } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
    } catch (wsErr) {
      console.error('[WS] Failed to broadcast ORDERS_UPDATE on items update:', wsErr.message);
    }

    // Sync updated items & Cost Price to Google Sheets (fire-and-forget)
    try {
      const sheetsService = require('../services/sheets.service');
      sheetsService.updateOrderRow(populatedOrder || order).catch(err =>
        console.error('[Sheets] Failed to update order row on items/CP update:', err.message)
      );
    } catch (_) {}

    res.json({
      success: true,
      message: 'Order items and cost price updated successfully',
      order: populatedOrder || order
    });
  } catch (error) {
    console.error('adminUpdateOrderItems error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.adminUpdateCourierCharge = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { courierCharge } = req.body;

    if (courierCharge === undefined || courierCharge === null || isNaN(Number(courierCharge))) {
      return res.status(400).json({ success: false, message: 'Valid courierCharge is required' });
    }

    const order = await Order.findByIdAndUpdate(
      id,
      { courierCharge: Math.max(0, Number(courierCharge)) },
      { new: true }
    ).populate('user').populate('items.product');

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Audit Log: Courier Charge Updated by Admin
    auditService.logAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'ADMIN_COURIER_CHARGE_UPDATE',
      targetId: order._id,
      targetModel: 'Order',
      changes: { courierCharge: Number(courierCharge) }
    }, req);

    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(userId);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          agentId: req.user?._id,
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}

    try {
      const { broadcastToRoles } = require('../services/websocket.service');
      broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
    } catch (wsErr) {
      console.error('[WS] Failed to broadcast ORDERS_UPDATE on courier charge update:', wsErr.message);
    }

    // Sync updated courier charge to Google Sheets (fire-and-forget)
    try {
      const sheetsService = require('../services/sheets.service');
      sheetsService.updateOrderRow(order).catch(err =>
        console.error('[Sheets] Failed to update order row on courier charge update:', err.message)
      );
    } catch (_) {}

    res.json({
      success: true,
      message: 'Courier charge updated successfully',
      order
    });
  } catch (error) {
    console.error('adminUpdateCourierCharge error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};


