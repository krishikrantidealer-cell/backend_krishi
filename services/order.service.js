const Order = require('../models/Order');
const Product = require('../models/Product');
const Cart = require('../models/Cart');
const User = require('../models/User');
const CheckoutSession = require('../models/CheckoutSession');
const couponService = require('./coupon.service');
const sheetsService = require('./sheets.service');
const whatsappService = require('./whatsapp.service');
const axios = require('axios');

class OrderService {
  async confirmOrder(session, paymentData, overrideAddress = null) {
    if (session.orderCreated && session.createdOrderId) {
      const existing = await Order.findById(session.createdOrderId).populate('items.product');
      if (existing) return existing;
    }

    console.log(`[OrderService] Confirming order for Session: ${session.razorpayOrderId}`);

    // Create the Order from session data
    const orderId = 'ORD-' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 1000);

    const isPartial = session.paymentMethod === 'Partial' || (session.advanceAmount > 0 && session.advanceAmount < session.totalAmount);
    const advanceAmount = isPartial ? session.advanceAmount : session.totalAmount;
    const remainingAmount = isPartial ? Math.max(0, session.totalAmount - session.advanceAmount) : 0;

    const order = await Order.create({
      user: session.user,
      orderId,
      items: session.items,
      totalAmount: session.totalAmount,
      discountAmount: session.discountAmount,
      couponCode: session.couponCode,
      freeItems: session.freeItems || [],
      shippingAddress: overrideAddress || session.shippingAddress,
      paymentMethod: isPartial ? 'Partial' : 'Online',
      paymentStatus: isPartial ? (remainingAmount === 0 ? 'Paid' : 'Partially Paid') : 'Paid',
      razorpayPaymentId: paymentData.razorpayPaymentId,
      advanceAmount: advanceAmount,
      remainingAmount: remainingAmount
    });

    // Invalidate analytics caches
    this._invalidateAnalyticsCache().catch(() => {});

    // Attribution & Meta CAPI Stage Event (First order / Repeat order)
    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(session.user);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}

    // Atomically decrement stock for each ordered item
    if (Array.isArray(session.items)) {
      for (const item of session.items) {
        const prodId = item.product?._id || item.product;
        const qty = parseInt(item.quantity || 1, 10);
        if (prodId && qty > 0) {
          try {
            await Product.findByIdAndUpdate(prodId, {
              $inc: {
                stock: -qty,
                totalStock: -qty
              }
            });
          } catch (stockErr) {
            console.error(`[Stock Decrement Error] Failed for product ${prodId}:`, stockErr.message);
          }
        }
      }
    }

    // Mark session as completed
    session.orderCreated = true;
    session.createdOrderId = order._id;
    session.status = 'Completed';
    await session.save();

    // Clear cart (if it's still full)
    const cart = await Cart.findOne({ user: session.user });
    if (cart) {
      cart.items = [];
      cart.totalAmount = 0;
      cart.appliedCoupon = undefined;
      await cart.save();
    }

    // Sync to Google Sheets asynchronously (non-blocking)
    sheetsService.appendOrder(order).catch(err => {
      console.error('[Sheets Sync Non-blocking Error]:', err.message);
    });

    User.findById(session.user).then(user => {
      if (user) {
        whatsappService.notifyNewOrder(order, user);
        whatsappService.notifyOrderSuccessToUser(order, user);
      }
    }).catch(() => {});
    require('./orderAdminWhatsapp.service').notifyNewOrder(order).catch(() => {});

    return order;
  }

  async createOrderFromCart(userId, paymentMethod = 'Online', shippingAddress = null, paymentData = {}) {
    // 0. Idempotency First: Check if an order already exists with this paymentId (Prevents duplicate charges/errors)
    if (paymentData.razorpayPaymentId) {
      const existingOrder = await Order.findOne({ razorpayPaymentId: paymentData.razorpayPaymentId });
      if (existingOrder) {
        console.log(`[OrderService] Idempotency: Order already exists for paymentId ${paymentData.razorpayPaymentId}: ${existingOrder.orderId}`);
        return existingOrder;
      }
    }

    // 1. Check if a CheckoutSession exists for this Razorpay Order (100% Reliability flow)
    if (paymentData.razorpayOrderId) {
      const session = await CheckoutSession.findOne({ razorpayOrderId: paymentData.razorpayOrderId });
      if (session) {
        return await this.confirmOrder(session, paymentData, shippingAddress);
      }
    }

    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }
    // Safety: If they've already paid (razorpayPaymentId is present), we MUST allow order creation
    // even if KYC is pending, otherwise we lose the order while having their money.
    if (!user.isKycComplete && !paymentData.razorpayPaymentId) {
      throw new Error('KYC verification is pending. Please wait for administrator approval to place orders.');
    }

    // 2. Secure Signature Verification (Prevents Fraud)
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    const isWebhookRecovery = paymentData.isWebhook || paymentData.razorpaySignature === 'recovered_from_webhook_notes';
    if (
      !isWebhookRecovery &&
      (paymentMethod === 'Online' || paymentMethod === 'Partial') &&
      keySecret &&
      !keySecret.includes('YOUR_RAZORPAY_KEY_SECRET') &&
      paymentData.razorpayOrderId &&
      paymentData.razorpayPaymentId &&
      paymentData.razorpaySignature
    ) {
      const crypto = require('crypto');
      const expectedSignature = crypto
        .createHmac('sha256', keySecret)
        .update(paymentData.razorpayOrderId + '|' + paymentData.razorpayPaymentId)
        .digest('hex');
      if (expectedSignature !== paymentData.razorpaySignature) {
        throw new Error('Security Alert: Razorpay signature verification failed. Payment is not authentic!');
      }
    }

    // 3. Get the user's cart
    let cart = await Cart.findOne({ user: userId }).populate('items.product');

    // Recovery 1: If cart is empty, check for recent uncompleted CheckoutSession for this user
    if (!cart || cart.items.length === 0) {
      const recentSession = await CheckoutSession.findOne({
        user: userId,
        orderCreated: { $ne: true }
      }).sort({ createdAt: -1 });

      if (recentSession && recentSession.items && recentSession.items.length > 0) {
        const sessionAgeMs = Date.now() - new Date(recentSession.createdAt).getTime();
        // Within 24 hours
        if (sessionAgeMs < 24 * 60 * 60 * 1000) {
          console.log(`[OrderService] Recovered order from recent CheckoutSession (${recentSession._id}) for user: ${userId}`);
          return await this.confirmOrder(recentSession, paymentData, shippingAddress);
        }
      }
    }

    // Recovery 2: If cart is still empty, check if client provided fallback items
    if ((!cart || cart.items.length === 0) && Array.isArray(paymentData.items) && paymentData.items.length > 0) {
      console.log(`[OrderService] Reconstructing cart from client fallback items for user: ${userId}`);
      const Product = require('../models/Product');
      if (!cart) {
        cart = new Cart({ user: userId, items: [] });
      }
      for (const item of paymentData.items) {
        const prod = await Product.findById(item.productId);
        if (prod) {
          cart.items.push({
            product: prod._id,
            variantId: item.variantId,
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0
          });
        }
      }
      if (paymentData.couponCode) {
        cart.appliedCoupon = paymentData.couponCode;
      }
      await cart.save();
      cart = await Cart.findOne({ user: userId }).populate('items.product');
    }

    if (!cart || cart.items.length === 0) {
      throw new Error('Your cart is empty');
    }

    const cartService = require('./cart.service');
    cartService.calculateTotal(cart);

    // 2. Take a snapshot of the cart items (with safety checks)
    const orderItems = cart.items
      .filter(item => item.product) // Skip items where product was deleted
      .map(item => {
        let variantName = 'Standard';
        let variantCostPrice = 0;
        if (item.product.variants) {
          const variant = item.product.variants.id(item.variantId);
          if (variant) {
            variantName = variant.size || 'Standard';
            if ((item.isCustomBasePack || item.packVolume) && variant.costRate) {
              const rateNum = parseFloat(variant.costRate.replace(/[^0-9.]/g, '')) || 0;
              variantCostPrice = item.packVolume ? (rateNum * item.packVolume) : (variant.costPrice || 0);
            } else {
              variantCostPrice = variant.costPrice || 0;
            }
          }
        }
        return {
          product: item.product._id,
          variantId: item.variantId,
          title: item.product.title || 'Unknown Product',
          vendor: item.product.vendor,
          image: item.product.images && item.product.images.length > 0 ? item.product.images[0] : null,
          quantity: item.quantity,
          price: item.price,
          costPrice: variantCostPrice,
          variant: variantName
        };
      });

    if (orderItems.length === 0) {
      throw new Error('All products in your cart are no longer available. Please clear your cart and try again.');
    }

    // 3. Figure out the shipping address
    const address = shippingAddress || user.address;

    if (!address || !address.pincode) {
      throw new Error('Please provide a complete shipping address');
    }

    // 4. Calculate final price with Coupon
    let discountAmount = 0;
    let finalAmount = cart.totalAmount;
    let freeProductAdded = null;
    let freeProductImage = null;
    let freeProductQuantity = 1;
    let finalCouponCode = null;

    if (cart.appliedCoupon) {
      // This will throw an error if the coupon is invalid or cart doesn't meet requirements
      const couponResult = await couponService.applyCoupon(userId, cart.appliedCoupon, cart.totalAmount);
      discountAmount = couponResult.discountAmount;
      finalAmount = couponResult.finalAmount;
      freeProductAdded = couponResult.freeProductAdded;
      freeProductImage = couponResult.freeProductImage;
      freeProductQuantity = couponResult.freeProductQuantity;
      finalCouponCode = cart.appliedCoupon.toUpperCase();
    }

    // 5. Generate a unique, readable Order ID (e.g. ORD-123456)
    const orderId = 'ORD-' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 1000);

    let finalPaymentMethod = paymentMethod === 'Partial' || (paymentMethod && paymentMethod.toLowerCase() === 'partial') ? 'Partial' : 'Online';
    let advanceAmount = Number(paymentData.advanceAmount) || 0;
    let remainingAmount = Number(paymentData.remainingAmount) || 0;
    let paymentStatus = 'Pending';

    // Verify payment with Razorpay or determine partial amounts
    if (paymentData.razorpayPaymentId) {
      let paidAmount = advanceAmount;
      const keyId = process.env.RAZORPAY_KEY_ID;
      const keySecret = process.env.RAZORPAY_KEY_SECRET;

      if (keyId && keySecret && !keySecret.includes('YOUR_RAZORPAY_KEY_SECRET')) {
        try {
          const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
          const rzpPaymentRes = await axios.get(`https://api.razorpay.com/v1/payments/${paymentData.razorpayPaymentId}`, {
            headers: { 'Authorization': `Basic ${auth}` },
            timeout: 5000
          });
          if (rzpPaymentRes.data && rzpPaymentRes.data.amount) {
            paidAmount = rzpPaymentRes.data.amount / 100;
          }
        } catch (rzpErr) {
          console.warn('[OrderService] Could not fetch Razorpay payment details, using payload values:', rzpErr.message);
        }
      }

      if (paidAmount < finalAmount || finalPaymentMethod === 'Partial') {
        finalPaymentMethod = 'Partial';
        advanceAmount = paidAmount > 0 ? paidAmount : (advanceAmount > 0 ? advanceAmount : Math.round(finalAmount * 0.1));
        remainingAmount = Math.max(0, finalAmount - advanceAmount);
        paymentStatus = remainingAmount === 0 ? 'Paid' : 'Partially Paid';
      } else {
        finalPaymentMethod = 'Online';
        advanceAmount = finalAmount;
        remainingAmount = 0;
        paymentStatus = 'Paid';
      }
    } else {
      if (finalPaymentMethod === 'Partial') {
        remainingAmount = remainingAmount > 0 ? remainingAmount : Math.max(0, finalAmount - advanceAmount);
        paymentStatus = 'Pending';
      } else {
        paymentStatus = 'Pending';
      }
    }

    // 6. Create the Order
    const order = await Order.create({
      user: userId,
      orderId,
      items: orderItems,
      totalAmount: finalAmount, // Saved final amount
      discountAmount: discountAmount,
      couponCode: finalCouponCode,
      freeItems: freeProductAdded ? [{
        name: freeProductAdded,
        imageUrl: freeProductImage,
        quantity: freeProductQuantity,
        isFree: true
      }] : (cart.freeItems && cart.freeItems.length > 0 ? cart.freeItems.map(f => ({
        name: f.name,
        imageUrl: f.imageUrl || null,
        quantity: f.quantity || 1,
        isFree: true
      })) : []),
      shippingAddress: address,
      paymentMethod: finalPaymentMethod,
      paymentStatus: paymentStatus,
      razorpayPaymentId: paymentData.razorpayPaymentId || null,
      advanceAmount: advanceAmount,
      remainingAmount: remainingAmount
    });

    // 7. Clear the user's cart thoroughly
    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(userId);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}
    cart.items = [];
    cart.totalAmount = 0;
    cart.appliedCoupon = undefined;
    cart.discountAmount = 0;
    cart.finalAmount = 0;
    cart.freeItems = [];
    await cart.save();

    // 8. Sync new order to Google Sheets reliably before returning
    try {
      await Promise.race([
        sheetsService.appendOrder(order),
        new Promise(resolve => setTimeout(resolve, 3500))
      ]);
    } catch (err) {
      console.error('[Sheets] Failed to append new order:', err.message);
    }

    // 9. Send WhatsApp notification to admin & user (fire-and-forget)
    whatsappService.notifyNewOrder(order, user).catch(err =>
      console.error('[WhatsApp] Failed to send admin notification:', err.message)
    );
    whatsappService.notifyOrderSuccessToUser(order, user).catch(err =>
      console.error('[WhatsApp] Failed to send user notification:', err.message)
    );
    require('./orderAdminWhatsapp.service').notifyNewOrder(order).catch(err =>
      console.error('[OrderAdminWA] Failed to send admin alert:', err.message)
    );

    // Invalidate analytics caches
    this._invalidateAnalyticsCache().catch(() => {});

    // Attribution & Meta CAPI Stage Event (First order / Repeat order)
    try {
      const attributionService = require('../services/attribution.service');
      const orderUser = await User.findById(session.user);
      if (orderUser) {
        const isFirst = !orderUser.firstOrderAt;
        await attributionService.recordStageEvent({
          user: orderUser,
          stage: isFirst ? 'First order' : 'Repeat order',
          metadata: { orderId: order._id, amount: order.totalAmount }
        });
      }
    } catch (_) {}

    return order;
  }

  async initializeRazorpayPayment(userId, paymentMethod = 'Online', partialPercent = null, shippingAddress = null, clientItems = null, couponCode = null) {
    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }
    if (!user.isKycComplete) {
      throw new Error('KYC verification is pending. Please wait for administrator approval to place orders.');
    }

    const Cart = require('../models/Cart');
    const Product = require('../models/Product');
    const axios = require('axios');

    // 1. Get the user's cart
    let cart = await Cart.findOne({ user: userId }).populate('items.product');

    // If server cart is empty or missing, but client provided items, sync them into the cart
    if ((!cart || cart.items.length === 0) && Array.isArray(clientItems) && clientItems.length > 0) {
      console.log(`[OrderService] Server cart empty during initializePayment. Re-populating from client items for user: ${userId}`);
      if (!cart) {
        cart = new Cart({ user: userId, items: [] });
      }
      for (const item of clientItems) {
        const prod = await Product.findById(item.productId);
        if (prod) {
          cart.items.push({
            product: prod._id,
            variantId: item.variantId,
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0
          });
        }
      }
      if (couponCode) {
        cart.appliedCoupon = couponCode;
      }
      await cart.save();
      cart = await Cart.findOne({ user: userId }).populate('items.product');
    }

    if (!cart || cart.items.length === 0) {
      throw new Error('Your cart is empty');
    }

    const cartService = require('./cart.service');
    cartService.calculateTotal(cart);

    // 2. Calculate final price with Coupon
    let finalAmount = cart.totalAmount;

    if (cart.appliedCoupon) {
      const couponResult = await couponService.applyCoupon(userId, cart.appliedCoupon, cart.totalAmount);
      finalAmount = couponResult.finalAmount;
    }

    // 3. Determine actual amount to pay in paise
    let amountToPay = finalAmount;
    if (paymentMethod === 'Partial' && partialPercent) {
      amountToPay = finalAmount * (partialPercent / 100);
    }

    const amountInPaise = Math.round(amountToPay * 100);

    // 4. Generate Razorpay Order via Secure API call
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keyId || !keySecret || keySecret.includes('YOUR_RAZORPAY_KEY_SECRET')) {
      // Return a structured fallback/warning order if keys are not fully configured
      return {
        id: 'mock_order_' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 100),
        amount: amountInPaise,
        currency: 'INR',
        isMock: true
      };
    }

    try {
      const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const response = await axios.post('https://api.razorpay.com/v1/orders', {
        amount: amountInPaise,
        currency: 'INR',
        receipt: `rcpt_ORD_${Date.now().toString().slice(-6)}`,
        notes: {
          userId: userId.toString(),
          userPhone: user.phoneNumber || ''
        }
      }, {
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/json'
        }
      });

      const razorpayOrder = response.data;

      // --- SAVE CHECKOUT SESSION (100% RELIABILITY ENGINE) ---
      try {
        const orderItems = cart.items.map(item => {
          let variantName = 'Standard';
          let variantCostPrice = 0;
          if (item.product && item.product.variants) {
            const variant = item.product.variants.id(item.variantId);
            if (variant) {
              variantName = variant.size || 'Standard';
              if ((item.isCustomBasePack || item.packVolume) && variant.costRate) {
                const rateNum = parseFloat(variant.costRate.replace(/[^0-9.]/g, '')) || 0;
                variantCostPrice = item.packVolume ? (rateNum * item.packVolume) : (variant.costPrice || 0);
              } else {
                variantCostPrice = variant.costPrice || 0;
              }
            }
          }
          return {
            product: item.product._id,
            variantId: item.variantId,
            title: item.product.title,
            vendor: item.product.vendor,
            image: item.product.images && item.product.images.length > 0 ? item.product.images[0] : null,
            quantity: item.quantity,
            price: item.price,
            costPrice: variantCostPrice,
            variant: variantName
          };
        });

        await CheckoutSession.create({
          user: userId,
          razorpayOrderId: razorpayOrder.id,
          items: orderItems,
          totalAmount: finalAmount,
          discountAmount: cart.discountAmount || 0,
          couponCode: cart.appliedCoupon,
          freeItems: cart.freeItems && cart.freeItems.length > 0 ? cart.freeItems.map(f => ({
            name: f.name,
            imageUrl: f.imageUrl || null,
            quantity: f.quantity || 1,
            isFree: true
          })) : [],
          shippingAddress: shippingAddress || user.address, // Capture current address
          paymentMethod: paymentMethod,
          advanceAmount: amountToPay,
          remainingAmount: finalAmount - amountToPay
        });
        console.log(`[OrderService] Created CheckoutSession for Razorpay Order: ${razorpayOrder.id}`);
      } catch (sessionErr) {
        console.error(`[OrderService] Failed to create CheckoutSession:`, sessionErr.message);
        // We don't throw here to avoid blocking the payment UI,
        // but the "safety net" will be missing for this transaction.
      }

      return razorpayOrder;
    } catch (err) {
      const errorMsg = err.response && err.response.data && err.response.data.error 
        ? err.response.data.error.description 
        : err.message;
      throw new Error(`Razorpay initialization failed: ${errorMsg}`);
    }
  }

  async getUserOrders(userId) {
    return await Order.find({ user: userId })
      .populate('items.product')
      .sort({ createdAt: -1 });
  }

  // --- ADMIN METHODS ---
  async getAllOrders(filters = {}) {
    const query = {};
    if (filters.status) query.orderStatus = filters.status;
    if (filters.paymentStatus) query.paymentStatus = filters.paymentStatus;

    if (filters.startDate || filters.endDate) {
      query.placedAt = {};
      if (filters.startDate) query.placedAt.$gte = new Date(filters.startDate);
      if (filters.endDate) {
        const end = new Date(filters.endDate);
        if (!String(filters.endDate).includes('T')) {
          end.setHours(23, 59, 59, 999);
        }
        query.placedAt.$lte = end;
      }
    }

    const targetUser = filters.userId || filters.user;

    if (targetUser) {
      const mongoose = require('mongoose');
      if (mongoose.Types.ObjectId.isValid(targetUser)) {
        query.user = new mongoose.Types.ObjectId(targetUser);
      } else {
        query.user = targetUser;
      }
    } else if (filters.salesAgentId) {
      const mongoose = require('mongoose');
      const agentObjId = mongoose.Types.ObjectId.isValid(filters.salesAgentId)
        ? new mongoose.Types.ObjectId(filters.salesAgentId)
        : filters.salesAgentId;
      const userObjIds = (filters.users || []).map(id =>
        mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
      );

      // Sales agent sees orders for assigned dealers OR orders they created directly
      query.$or = [
        { user: { $in: userObjIds } },
        { createdBy: agentObjId }
      ];
    } else if (filters.users) {
      // If users array is provided (even if empty), filter strictly by it.
      query.user = { $in: filters.users };
    }
    
    console.log(`[OrderService] Final MongoDB Query:`, JSON.stringify(query));

    return await Order.find(query)
      .populate({
        path: 'user',
        select: 'firstName lastName phoneNumber role kycStatus isKycComplete shopName assignedAgent',
        populate: {
          path: 'assignedAgent',
          select: 'firstName lastName phoneNumber'
        }
      })
      .populate('createdBy', 'firstName lastName phoneNumber email')
      .populate('items.product', 'title name slug price unit sku thumbnail')
      .sort({ createdAt: -1 })
      .lean();
  }

  async updateOrderStatus(orderId, status, awbNumber = null, courierName = null, trackingUrl = null, paymentStatus = null) {
    const order = await Order.findById(orderId);
    if (!order) throw new Error('Order not found');

    if (status) order.orderStatus = status;
    if (awbNumber) {
      order.awbNumber = awbNumber.toString().trim();
      if (!trackingUrl && !order.trackingUrl) {
        order.trackingUrl = `https://www.delhivery.com/track/package/${order.awbNumber}`;
      }
    }
    if (courierName) order.courierName = courierName;
    if (trackingUrl) order.trackingUrl = trackingUrl;

    if (paymentStatus) {
      order.paymentStatus = paymentStatus;
      if (paymentStatus === 'Paid') {
        order.advanceAmount = order.totalAmount;
        order.remainingAmount = 0;
      }
    }

    if (status === 'Processing') order.processingAt = new Date();
    else if (status === 'Shipped') order.shippedAt = new Date();
    else if (status === 'In-Transit' || status === 'In Transit') order.inTransitAt = new Date();
    else if (status === 'Out for Delivery') order.outForDeliveryAt = new Date();
    else if (status === 'Delivered') order.deliveredAt = new Date();
    else if (status === 'Cancelled') order.cancelledAt = new Date();
    else if (status === 'RTO' || status === 'RTO In-Transit' || status === 'RTO Delivered') order.rtoAt = new Date();

    await order.save();

    // Sync updated order status to Google Sheets (fire-and-forget)
    sheetsService.updateOrderRow(order).catch(err =>
      console.error('[Sheets] Failed to update order row:', err.message)
    );

    // Send WhatsApp notification to admin (fire-and-forget)
    whatsappService.notifyOrderStatusUpdate(order).catch(err =>
      console.error('[WhatsApp] Failed to send status update notification:', err.message)
    );

    // Trigger Notification
    const notificationService = require('./notification.service');
    notificationService.sendUtilityNotification(
      order.user,
      `Order Status Update: ${status} 📦`,
      `Your order ${order.orderId} is now ${status}.`,
      `/order_details/${order._id}`
    ).catch(err => console.error("Error sending order status notification:", err));

    return order;
  }

  async getOrderById(userId, orderId) {
    const order = await Order.findOne({ _id: orderId, user: userId })
      .populate('items.product');
    if (!order) throw new Error('Order not found');
    return order;
  }

  async syncDelhiveryTracking(orderId, userId = null) {
    const axios = require('axios');
    const query = userId ? { _id: orderId, user: userId } : { _id: orderId };
    const order = await Order.findOne(query);
    if (!order || !order.awbNumber) return order;

    const token = process.env.DELHIVERY_API_TOKEN;
    if (!token || token.includes('YOUR_DELHIVERY_API_TOKEN')) {
      return order;
    }

    try {
      const response = await axios.get(`https://track.delhivery.com/api/v1/packages/json/?waybill=${order.awbNumber}`, {
        headers: {
          'Authorization': `Token ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 5000
      });

      const packageData = response.data && response.data.ShipmentData && response.data.ShipmentData[0] && response.data.ShipmentData[0].Shipment;
      if (packageData && packageData.Status) {
        const rawStatus = packageData.Status.Status || '';
        const previousStatus = order.orderStatus;
        const previousCourierStatus = order.courierStatus;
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

        // Trigger Notification + WS push + WhatsApp if order status or courier status changed
        if (previousStatus !== order.orderStatus || previousCourierStatus !== order.courierStatus) {
          await order.save();

          // Sync updated order status to Google Sheets (fire-and-forget)
          try {
            const sheetsService = require('./sheets.service');
            sheetsService.updateOrderRow(order).catch(err =>
              console.error('[Sheets] Failed to update order row from Delhivery sync:', err.message)
            );
          } catch (_) {}

          const targetUserId = order.user ? order.user.toString() : userId?.toString();
          if (targetUserId) {
            const notificationService = require('./notification.service');
            notificationService.sendUtilityNotification(
              targetUserId,
              `Order Status Update: ${order.orderStatus}`,
              `Your order #${order.orderId || order._id.toString().slice(-6).toUpperCase()} is now ${order.orderStatus}.`,
              `/order_details/${order._id}`
            ).catch(err => console.error('[Notification] Failed to send status update:', err.message));

            // Trigger WhatsApp milestone notifications
            try {
              const whatsappAutomationService = require('./whatsappAutomation.service');
              const User = require('../models/User');
              User.findById(targetUserId).then(user => {
                if (!user) return;
                if (order.orderStatus === 'Shipped') whatsappAutomationService.notifyOrderShipped(user, order).catch(() => {});
                else if (order.orderStatus === 'Delivered') whatsappAutomationService.notifyOrderDelivered(user, order).catch(() => {});
                else if (order.orderStatus === 'Cancelled') whatsappAutomationService.notifyOrderCancelled(user, order).catch(() => {});
              }).catch(() => {});
            } catch (_) {}

            try {
              const { sendToUser, broadcastToRoles } = require('./websocket.service');
              sendToUser(targetUserId, {
                type: 'ORDER_STATUS_UPDATE',
                orderId: order._id.toString(),
                orderStatus: order.orderStatus,
                courierStatus: order.courierStatus || null
              });
              broadcastToRoles(['admin', 'sales'], { type: 'ORDERS_UPDATE' });
            } catch (wsErr) {
              console.error('[WS] Failed to push ORDER_STATUS_UPDATE from Delhivery sync:', wsErr.message);
            }
          }
        }
      }
      return order;
    } catch (err) {
      console.error(`[Delhivery Sync] Failed to sync order ${orderId}:`, err.message);
      return order;
    }
  }

  async _invalidateAnalyticsCache() {
    try {
      const { redisClient } = require('../config/redis');
      if (redisClient && redisClient.isOpen) {
        const districtKeys = await redisClient.keys('stats:district-analytics:*');
        const metricKeys = await redisClient.keys('stats:events:summary-metrics:*');
        const allKeys = [...(districtKeys || []), ...(metricKeys || [])];
        if (allKeys.length > 0) {
          await redisClient.del(allKeys);
        }
      }
    } catch (err) {
      console.error('[OrderService] Analytics cache invalidation error:', err.message);
    }
  }
}

module.exports = new OrderService();
