const CallLog = require('../models/CallLog');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const Contact = require('../models/Contact');
const User = require('../models/User');
const Order = require('../models/Order');
const Event = require('../models/Event');
const LeadStageEvent = require('../models/LeadStageEvent');
const Estimate = require('../models/Estimate');
const AuditLog = require('../models/AuditLog');

const normalizePhoneDigits = (raw) => {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  return digits.length > 10 && digits.startsWith('91') ? digits.slice(2) : digits;
};

const buildPhoneVariants = (cleanPhone) =>
  cleanPhone ? [cleanPhone, `91${cleanPhone}`, `+91${cleanPhone}`] : [];

/**
 * Customer 360° Unified Timeline Aggregator
 * Aggregates Lifecycle/Stage milestones, Status & Assignment changes, Calls,
 * WhatsApp Messages, Notes, Orders, Estimates, and App Telemetry chronologically.
 */
const getCustomerTimeline = async (req, res) => {
  try {
    const { phone, userId } = req.query;

    if (!phone && !userId) {
      return res.status(400).json({
        success: false,
        message: 'Either customer phone or userId is required'
      });
    }

    let cleanPhone = normalizePhoneDigits(phone);
    let phoneVariants = buildPhoneVariants(cleanPhone);

    // 1. Fetch User Profile
    let user = null;
    if (userId) {
      user = await User.findById(userId)
        .populate('assignedAgent', 'firstName lastName email phoneNumber')
        .lean();
    } else if (cleanPhone) {
      user = await User.findOne({
        $or: [
          { phoneNumber: { $in: phoneVariants } },
          { phone: { $in: phoneVariants } }
        ]
      })
        .populate('assignedAgent', 'firstName lastName email phoneNumber')
        .lean();
    }

    // Derive phone from user record when only userId was supplied
    if (!cleanPhone && user) {
      cleanPhone = normalizePhoneDigits(user.phoneNumber || user.phone);
      phoneVariants = buildPhoneVariants(cleanPhone);
    }

    // Role Security: sales reps may only view timelines for their own assigned leads/dealers
    if (req.user.role === 'sales') {
      if (!user || !user.assignedAgent) {
        return res.status(403).json({
          success: false,
          message: 'Access Denied: You can only view timeline for leads/dealers assigned to you.'
        });
      }
      const assignedId = user.assignedAgent._id?.toString() || user.assignedAgent.toString();
      if (assignedId !== req.user.id.toString()) {
        return res.status(403).json({
          success: false,
          message: 'Access Denied: Customer is assigned to another sales representative.'
        });
      }
    }

    const eventIdentifiers = [
      ...phoneVariants,
      ...(user?._id ? [user._id.toString()] : []),
      ...(user?.email ? [user.email] : [])
    ];

    const orderQuery = user?._id
      ? { user: user._id }
      : (phoneVariants.length ? { phoneNumber: { $in: phoneVariants } } : null);

    // 2. Fetch all timeline sources in parallel using indexed queries only
    const [callLogs, conversation, stageEvents, orders, estimates, appEvents, auditLogs] = await Promise.all([
      phoneVariants.length
        ? CallLog.find({ customerPhone: { $in: phoneVariants }, isDeleted: { $ne: true } })
            .select('direction status durationSeconds userDisposition followUpDate notes callSummary recordingUrl createdAt agentId')
            .populate('agentId', 'firstName lastName')
            .sort({ createdAt: -1 })
            .limit(40)
            .lean()
        : Promise.resolve([]),
      phoneVariants.length
        ? Conversation.findOne({ contactPhone: { $in: phoneVariants } }).select('_id').lean()
        : Promise.resolve(null),
      user?._id
        ? LeadStageEvent.find({ lead: user._id })
            .select('stage dispositionReason metadata capiSent changedAt createdAt agent')
            .populate('agent', 'firstName lastName')
            .sort({ changedAt: -1 })
            .limit(40)
            .lean()
        : Promise.resolve([]),
      orderQuery
        ? Order.find(orderQuery)
            .select('orderId totalAmount orderStatus paymentMethod paymentStatus items createdAt')
            .sort({ createdAt: -1 })
            .limit(25)
            .lean()
        : Promise.resolve([]),
      phoneVariants.length
        ? Estimate.find({ clientPhone: { $in: phoneVariants } })
            .select('estimateNo grandTotal totalQty status items createdAt createdBy')
            .populate('createdBy', 'firstName lastName')
            .sort({ createdAt: -1 })
            .limit(20)
            .lean()
        : Promise.resolve([]),
      eventIdentifiers.length
        ? Event.find({
            $or: [
              { user: { $in: eventIdentifiers } },
              { 'payload.targetUserId': { $in: eventIdentifiers } },
              { 'payload.leadId': { $in: eventIdentifiers } },
              { 'payload.dealerId': { $in: eventIdentifiers } },
              { 'payload.targetPhone': { $in: eventIdentifiers } }
            ]
          })
            .select('user eventType details description payload timestamp createdAt')
            .sort({ timestamp: -1 })
            .limit(50)
            .lean()
        : Promise.resolve([]),
      user?._id
        ? AuditLog.find({ targetId: user._id })
            .select('action targetModel changes timestamp createdAt adminId adminEmail')
            .populate('adminId', 'firstName lastName')
            .sort({ timestamp: -1 })
            .limit(25)
            .lean()
        : Promise.resolve([])
    ]);

    // Fetch WhatsApp messages if conversation exists (fallback to Contact lookup only if needed)
    let messages = [];
    let resolvedConvId = conversation?._id || null;
    if (!resolvedConvId && phoneVariants.length) {
      const contact = await Contact.findOne({ phone: { $in: phoneVariants } }).select('_id').lean();
      if (contact) {
        const conv = await Conversation.findOne({ contactId: contact._id }).select('_id').lean();
        resolvedConvId = conv?._id || null;
      }
    }
    if (resolvedConvId) {
      messages = await Message.find({ conversationId: resolvedConvId })
        .select('direction status content mediaUrl type createdAt sentBy')
        .populate('sentBy', 'firstName lastName')
        .sort({ createdAt: -1 })
        .limit(40)
        .lean();
    }

    const timelineItems = [];

    // Lead / Account creation milestone
    if (user?.createdAt) {
      const sourceLabel = user.source || user.registrationSource || 'Direct';
      timelineItems.push({
        id: `lifecycle_created_${user._id}`,
        type: 'lifecycle',
        title: 'Lead / Account Created',
        subtitle: `Source: ${sourceLabel}${user.leadQuality && user.leadQuality !== 'unknown' ? ` • Quality: ${user.leadQuality}` : ''}`,
        timestamp: user.createdAt,
        agentName: 'System',
        status: 'created',
        details: {
          source: sourceLabel,
          leadQuality: user.leadQuality
        }
      });
    }

    // CRM Stage milestones (LeadStageEvent)
    for (const ev of stageEvents) {
      const agentName = ev.agent
        ? `${ev.agent.firstName || ''} ${ev.agent.lastName || ''}`.trim()
        : 'System';
      timelineItems.push({
        id: `stage_${ev._id}`,
        type: 'stage',
        title: `Stage: ${ev.stage}`,
        subtitle: ev.dispositionReason
          ? `Reason: ${ev.dispositionReason}`
          : (ev.metadata?.salesStatus ? `Triggered by status: ${ev.metadata.salesStatus}` : 'CRM lifecycle milestone'),
        timestamp: ev.changedAt || ev.createdAt,
        agentName: agentName || 'System',
        status: ev.stage,
        details: {
          stage: ev.stage,
          dispositionReason: ev.dispositionReason,
          capiSent: ev.capiSent,
          metadata: ev.metadata
        }
      });
    }

    // Calls
    for (const call of callLogs) {
      const dur = call.durationSeconds || 0;
      const mins = Math.floor(dur / 60);
      const secs = dur % 60;
      const durText = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
      timelineItems.push({
        id: `call_${call._id}`,
        type: 'call',
        title: `${call.direction === 'inbound' ? 'Inbound Call' : 'Outbound Call'} (${(call.status || 'unknown').toUpperCase()})`,
        subtitle: `Duration: ${durText}${call.userDisposition ? ` • Disposition: ${call.userDisposition}` : ''}`,
        timestamp: call.createdAt,
        agentName: call.agentId ? `${call.agentId.firstName || ''} ${call.agentId.lastName || ''}`.trim() : 'System',
        recordingUrl: call.recordingUrl || null,
        status: call.status,
        details: {
          direction: call.direction,
          duration: dur,
          disposition: call.userDisposition,
          followUpDate: call.followUpDate,
          notes: call.notes || call.callSummary
        }
      });
    }

    // WhatsApp Messages
    for (const msg of messages) {
      timelineItems.push({
        id: `msg_${msg._id}`,
        type: 'whatsapp',
        title: `${msg.direction === 'incoming' ? 'Incoming WhatsApp' : 'Outgoing WhatsApp'} (${msg.status || 'sent'})`,
        subtitle: msg.content || (msg.mediaUrl ? `[Attachment: ${msg.type || 'media'}]` : ''),
        timestamp: msg.createdAt,
        agentName: msg.sentBy
          ? `${msg.sentBy.firstName || ''} ${msg.sentBy.lastName || ''}`.trim()
          : (msg.direction === 'incoming' ? 'Customer' : 'Bot / WABA'),
        mediaUrl: msg.mediaUrl || null,
        status: msg.status,
        details: {
          direction: msg.direction,
          messageType: msg.type
        }
      });
    }

    // Notes, Status Changes & Agent Assignments
    if (user && Array.isArray(user.notesHistory)) {
      for (const [idx, note] of user.notesHistory.entries()) {
        const noteType = note.type || 'general';
        let itemType = 'note';
        let defaultTitle = 'Internal Note';
        if (noteType === 'status_change') {
          itemType = 'status_change';
          defaultTitle = 'Status Updated';
        } else if (noteType === 'assignment') {
          itemType = 'assignment';
          defaultTitle = 'Agent Assignment';
        }

        timelineItems.push({
          id: `note_${user._id}_${idx}`,
          type: itemType,
          title: note.title || defaultTitle,
          subtitle: note.note || '',
          timestamp: note.createdAt || user.updatedAt,
          agentName: note.author || note.adminName || 'Agent',
          status: note.status || null,
          details: {
            noteType,
            priority: note.priority || 'medium',
            status: note.status
          }
        });
      }
    }

    // Orders
    for (const order of orders) {
      timelineItems.push({
        id: `order_${order._id}`,
        type: 'order',
        title: `Order #${order.orderId || order._id.toString().slice(-6)} (₹${order.totalAmount || 0})`,
        subtitle: `Status: ${order.orderStatus || 'Pending'} • Payment: ${order.paymentMethod || 'COD'} (${order.paymentStatus || 'Pending'})`,
        timestamp: order.createdAt,
        agentName: 'Order System',
        status: order.orderStatus,
        details: {
          orderId: order.orderId,
          total: order.totalAmount,
          paymentStatus: order.paymentStatus,
          itemCount: order.items?.length || 0
        }
      });
    }

    // Estimates / Quotations
    for (const est of estimates) {
      const creatorName = est.createdBy
        ? `${est.createdBy.firstName || ''} ${est.createdBy.lastName || ''}`.trim()
        : 'Sales Team';
      timelineItems.push({
        id: `estimate_${est._id}`,
        type: 'estimate',
        title: `Estimate #${est.estimateNo} (₹${est.grandTotal || 0})`,
        subtitle: `Status: ${(est.status || 'draft').toUpperCase()} • Items: ${est.items?.length || 0}`,
        timestamp: est.createdAt,
        agentName: creatorName || 'Sales Team',
        status: est.status,
        details: {
          estimateNo: est.estimateNo,
          grandTotal: est.grandTotal,
          totalQty: est.totalQty
        }
      });
    }

    // App Telemetry & Staff Events
    const staffEventSet = new Set([
      'profile_view', 'assign_agent', 'bulk_assign_agent', 'update_dealer_status',
      'update_lead_status', 'add_dealer_note', 'add_lead_note', 'note_added',
      'toggle_block', 'edit_dealer', 'edit_lead', 'delete_lead', 'delete_dealer',
      'kyc_verified', 'kyc_rejected', 'kyc_status_updated', 'lead_converted',
      'call_logged', 'whatsapp_message_sent', 'order_created_by_agent',
      'estimate_created', 'estimate_shared', 'permanent_delete_user', 'restore_user'
    ]);

    for (const ev of appEvents) {
      const p = ev.payload || {};
      const evType = (ev.eventType || '').toLowerCase();
      const isStaff = staffEventSet.has(evType) || Boolean(p.performedBy || p.actorRole === 'admin' || p.actorRole === 'sales');
      const actor = p.performedBy || p.actor || (isStaff && ev.user ? ev.user : 'Customer App');

      const prettyEvent = ev.eventType ? ev.eventType.replace(/_/g, ' ').toUpperCase() : 'USER ACTIVITY';
      let title = isStaff ? `Panel Action: ${prettyEvent}` : `App Event: ${prettyEvent}`;
      if (evType === 'profile_view') {
        title = `Profile Viewed by ${actor}`;
      }

      const parts = [];
      if (ev.details) parts.push(ev.details);
      else if (ev.description) parts.push(ev.description);
      if (p.productName || p.name) parts.push(`Product: ${p.productName || p.name}`);
      if (p.searchQuery || p.query) parts.push(`Search: "${p.searchQuery || p.query}"`);
      if (p.totalAmount || p.amount) parts.push(`Amount: ₹${p.totalAmount || p.amount}`);
      if (p.journeyPath) parts.push(`Journey: ${p.journeyPath}`);

      timelineItems.push({
        id: `event_${ev._id}`,
        type: isStaff ? 'lifecycle' : 'telemetry',
        title,
        subtitle: parts.join(' • '),
        timestamp: ev.timestamp || ev.createdAt,
        agentName: actor,
        details: {
          eventType: ev.eventType,
          isStaff,
          journeyPath: p.journeyPath
        }
      });
    }

    // Resolve any raw ObjectIds in auditLogs (e.g., assignedAgent) to agent names
    const auditAgentIds = [];
    for (const log of auditLogs) {
      const a = log.changes?.after?.assignedAgent;
      if (a && /^[0-9a-fA-F]{24}$/.test(String(a)) && !log.changes?.after?.assignedAgentName) {
        auditAgentIds.push(String(a));
      }
    }
    const agentNameMap = new Map();
    if (auditAgentIds.length > 0) {
      const agentDocs = await User.find({ _id: { $in: [...new Set(auditAgentIds)] } })
        .select('firstName lastName')
        .lean();
      for (const ag of agentDocs) {
        const nm = `${ag.firstName || ''} ${ag.lastName || ''}`.trim();
        if (nm) agentNameMap.set(String(ag._id), nm);
      }
    }

    // Admin Audit Logs (KYC approvals/rejections, upgrades, soft-deletes, etc.)
    for (const log of auditLogs) {
      const adminName = log.adminId
        ? `${log.adminId.firstName || ''} ${log.adminId.lastName || ''}`.trim()
        : (log.adminEmail || 'Admin');
      let auditSubtitle = log.targetModel ? `Target: ${log.targetModel}` : 'System audit event';
      const after = log.changes?.after;
      if (after && typeof after === 'object') {
        const summaryParts = [];
        if (after.status) summaryParts.push(`Status: ${after.status}`);
        if (after.kycStatus) summaryParts.push(`KYC: ${after.kycStatus}`);
        if (after.assignedAgentName || after.assignedAgent) {
          const rawAg = after.assignedAgentName || after.assignedAgent;
          const resolvedAg = agentNameMap.get(String(rawAg)) || rawAg;
          summaryParts.push(`Agent: ${resolvedAg}`);
        }
        if (summaryParts.length > 0) auditSubtitle = summaryParts.join(' • ');
      }
      timelineItems.push({
        id: `audit_${log._id}`,
        type: 'lifecycle',
        title: `Admin Action: ${(log.action || 'UPDATED').replace(/_/g, ' ')}`,
        subtitle: auditSubtitle,
        timestamp: log.timestamp || log.createdAt,
        agentName: adminName || 'Admin',
        status: log.action,
        details: {
          action: log.action,
          changes: log.changes
        }
      });
    }

    // Sort all aggregated items strictly chronologically (newest first)
    timelineItems.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    // Compute counts & latest-activity summary for admin visibility
    const counts = {
      total: timelineItems.length,
      stage: 0,
      status_change: 0,
      assignment: 0,
      call: 0,
      whatsapp: 0,
      order: 0,
      estimate: 0,
      note: 0,
      telemetry: 0,
      lifecycle: 0
    };
    for (const item of timelineItems) {
      if (Object.prototype.hasOwnProperty.call(counts, item.type)) {
        counts[item.type] += 1;
      }
    }

    const latestItem =
      timelineItems.find((i) => i.details?.eventType !== 'profile_view') ||
      timelineItems[0] ||
      null;
    const assignedAgentName = user?.assignedAgent
      ? `${user.assignedAgent.firstName || ''} ${user.assignedAgent.lastName || ''}`.trim()
      : null;

    res.json({
      success: true,
      data: {
        user: user ? {
          id: user._id,
          name: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.shopName || 'Customer',
          shopName: user.shopName,
          phone: user.phoneNumber || user.phone,
          preferredLanguage: user.preferredLanguage || 'en',
          kycStatus: user.kycStatus,
          currentStage: user.currentStage || 'New',
          status: user.status || 'prospect',
          kycApprovedAt: user.kycApprovedAt || null,
          firstOrderAt: user.firstOrderAt || null,
          createdAt: user.createdAt || null,
          assignedAgent: user.assignedAgent
        } : null,
        summary: {
          currentStage: user?.currentStage || 'New',
          salesStatus: user?.status || 'prospect',
          kycStatus: user?.kycStatus || 'pending',
          assignedAgentName,
          latestActivity: latestItem ? {
            id: latestItem.id,
            type: latestItem.type,
            title: latestItem.title,
            subtitle: latestItem.subtitle,
            timestamp: latestItem.timestamp,
            agentName: latestItem.agentName
          } : null,
          counts
        },
        timeline: timelineItems
      }
    });
  } catch (error) {
    console.error('[Customer 360 Timeline Error]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  getCustomerTimeline
};
