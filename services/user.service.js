const User = require('../models/User');
const notificationService = require('./notification.service');
const contactSyncService = require('./contactSync.service');

class UserService {
  async getAllUsers(filters = {}) {
    // Optionally filter by role, kycStatus, etc.
    const query = {};
    if (filters.trash === 'all' || filters.isDeleted === 'all' || filters.includeDeleted === 'true' || filters.includeDeleted === true) {
      // Return all users regardless of deletion status
    } else if (filters.trash === 'true' || filters.trash === true || filters.isDeleted === 'true' || filters.isDeleted === true) {
      query.isDeleted = true;
    } else {
      query.isDeleted = { $ne: true };
    }

    // Support Date Range Filtering
    if (filters.startDate || filters.endDate) {
      const dateField = (filters.trash === 'true' || filters.trash === true) ? 'deletedAt' : 'createdAt';
      query[dateField] = {};
      if (filters.startDate) {
        query[dateField].$gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const end = new Date(filters.endDate);
        end.setHours(23, 59, 59, 999);
        query[dateField].$lte = end;
      }
    }

    if (filters.role && filters.role !== 'all') query.role = filters.role;
    
    if (filters.kycStatus && filters.kycStatus !== 'all') {
      if (filters.kycStatus === 'not_verified') {
        query.kycStatus = { $ne: 'verified' };
      } else {
        query.kycStatus = filters.kycStatus;
      }
    }
    if (filters.assignedAgent) {
      if (filters.assignedAgent === 'unassigned') {
        query.assignedAgent = null;
      } else if (filters.assignedAgent === 'assigned') {
        query.assignedAgent = { $ne: null };
      } else if (filters.assignedAgent !== 'all') {
        query.assignedAgent = filters.assignedAgent;
      }
    } else if (filters.assignedAgentCondition) {
      query.assignedAgent = filters.assignedAgentCondition;
    }

    if (filters.source && filters.source !== 'all' && filters.source !== 'All Sources') {
      const src = String(filters.source).trim();
      if (src.toLowerCase() === 'meta lead form') {
        query.source = 'Meta Lead Form';
      } else if (src.toLowerCase() === 'organic') {
        query.source = 'Organic';
      } else if (src.toLowerCase().includes('facebook')) {
        query.source = { $regex: /facebook/i };
      } else if (src.toLowerCase().includes('instagram')) {
        query.source = { $regex: /instagram/i };
      } else if (src.toLowerCase().includes('google')) {
        query.source = { $regex: /google/i };
      } else {
        query.source = src;
      }
    }

    const andConditions = [];
    if (filters.salesScopeCondition) {
      andConditions.push(filters.salesScopeCondition);
    }
    if (filters.hasMyOperator === 'true' || filters.hasMyOperator === true) {
      andConditions.push({
        myoperator: true
      });
    }

    // Support database keyword search
    if (filters.search) {
      const cleanSearch = String(filters.search).trim();
      const escapedSearch = cleanSearch.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');
      const searchOr = [
        { firstName: searchRegex },
        { lastName: searchRegex },
        { shopName: searchRegex },
        { email: searchRegex },
        { phoneNumber: searchRegex },
        { 'address.cityTehsil': searchRegex },
        { 'address.villageArea': searchRegex },
        { 'address.state': searchRegex },
        { 'address.pincode': searchRegex }
      ];

      // If search contains digits, also search normalized 10-digit phone
      const digitsOnly = cleanSearch.replace(/\D/g, '');
      if (digitsOnly.length >= 6) {
        const phoneTerm = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : digitsOnly;
        searchOr.push({ phoneNumber: new RegExp(phoneTerm, 'i') });
      }

      if (andConditions.length > 0) {
        andConditions.push({ $or: searchOr });
      } else {
        query.$or = searchOr;
      }
    }
    
    if (andConditions.length > 0) {
      if (query.$or) {
        andConditions.push({ $or: query.$or });
        delete query.$or;
      }
      query.$and = andConditions;
    }
    
    const page = parseInt(filters.page) || 1;
    const limit = parseInt(filters.limit) || 0; // 0 means no limit
    const skip = (page - 1) * limit;

    const totalCount = await User.countDocuments(query);

    const baseQuery = User.find(query)
      .populate('assignedAgent', 'firstName lastName phoneNumber email')
      .select('-password -fcmToken -shippingAddresses')
      .sort(filters.trash === 'true' || filters.trash === true ? { deletedAt: -1 } : { assignedAt: -1, createdAt: -1 })
      .lean();

    if (limit > 0) {
      baseQuery.skip(skip).limit(limit);
    }

    const users = await baseQuery;
    const hasMore = limit > 0 ? (skip + users.length < totalCount) : false;

    return { users, totalCount, hasMore };
  }

  async getCustomerDirectoryStats() {
    const [
      total,
      active,
      deleted,
      assigned,
      unassigned,
      verifiedDealers,
      leads,
      agentAgg
    ] = await Promise.all([
      User.countDocuments({ role: 'user' }),
      User.countDocuments({ role: 'user', isDeleted: { $ne: true } }),
      User.countDocuments({ role: 'user', isDeleted: true }),
      User.countDocuments({ role: 'user', assignedAgent: { $ne: null } }),
      User.countDocuments({ role: 'user', assignedAgent: null }),
      User.countDocuments({ role: 'user', kycStatus: 'verified' }),
      User.countDocuments({ role: 'user', kycStatus: { $ne: 'verified' } }),
      User.aggregate([
        { $match: { role: 'user' } },
        {
          $group: {
            _id: '$assignedAgent',
            total: { $sum: 1 },
            active: { $sum: { $cond: [{ $ne: ['$isDeleted', true] }, 1, 0] } },
            deleted: { $sum: { $cond: [{ $eq: ['$isDeleted', true] }, 1, 0] } }
          }
        }
      ])
    ]);

    const agentIds = agentAgg
      .map(a => a._id)
      .filter(id => id && String(id) !== 'null');
    const agentDocs = await User.find({ _id: { $in: agentIds } })
      .select('firstName lastName phoneNumber email')
      .lean();
    const agentMap = {};
    agentDocs.forEach(a => {
      agentMap[String(a._id)] = a;
    });

    const agentBreakdown = agentAgg.map(a => {
      const isNull = !a._id;
      const agent = !isNull ? agentMap[String(a._id)] : null;
      return {
        agentId: isNull ? null : String(a._id),
        agentName: isNull
          ? 'Unassigned'
          : (agent ? `${agent.firstName || ''} ${agent.lastName || ''}`.trim() : 'Unknown Agent'),
        agentPhone: agent?.phoneNumber || '',
        total: a.total,
        active: a.active,
        deleted: a.deleted
      };
    });

    agentBreakdown.sort((a, b) => b.total - a.total);

    return {
      total,
      active,
      deleted,
      assigned,
      unassigned,
      verifiedDealers,
      leads,
      agentBreakdown
    };
  }

  async getProfile(userId, includeDeleted = false) {
    let user;
    const mongoose = require('mongoose');

    if (mongoose.Types.ObjectId.isValid(userId)) {
      user = await User.findById(userId);
    } else {
      // Fallback: search by phone or email if not a valid ObjectId
      user = await User.findOne({
        $or: [
          { phoneNumber: userId },
          { email: userId }
        ]
      });
    }

    if (!user || (user.isDeleted && !includeDeleted)) {
      throw new Error('User not found');
    }
    return user;
  }

  async updateProfile(userId, updateData) {
    // Only allow specific fields to be updated
    const allowedUpdates = [
      'permissions',
      'myoperator',
      'firstName',
      'lastName',
      'profileImage',
      'addressType',
      'address',
      'shopName',
      'gstNumber',
      'farmSize',
      'cropTypes',
      'preferredLanguage',
      'status',
      'notes',
      'leadStatus',
      'leadNotes',
      'monthlyTarget',
      'myoperatorConfig',
      'isAvailableForCalls',
      'notesHistory',
      'noteType',
      'notePriority',
      'nextFollowUpAt'
    ];
    const filteredUpdates = {};

    Object.keys(updateData).forEach(key => {
      if (allowedUpdates.includes(key)) {
        if (key === 'leadStatus') {
          filteredUpdates['status'] = updateData[key];
        } else if (key === 'leadNotes') {
          filteredUpdates['notes'] = updateData[key];
        } else {
          filteredUpdates[key] = updateData[key];
        }
      }
    });

    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    const oldStatus = user.status || '';
    const oldAssigned = user.assignedAgent ? String(user.assignedAgent) : '';

    // Handle Notes History
    if (filteredUpdates.notes && filteredUpdates.notes !== user.notes) {
      const historyItem = {
        note: filteredUpdates.notes,
        createdAt: new Date(),
        type: updateData.noteType || 'general',
        priority: updateData.notePriority || 'medium',
        status: filteredUpdates.status || user.status || ''
      };
      if (updateData.adminId) historyItem.adminId = updateData.adminId;
      if (updateData.adminName) historyItem.adminName = updateData.adminName;

      user.notesHistory = user.notesHistory || [];
      user.notesHistory.push(historyItem);
    }

    // Auto-log status changes even when notes text was not edited
    if (filteredUpdates.status && filteredUpdates.status !== oldStatus) {
      const statusEntry = {
        title: 'Status Updated',
        note: `Status changed: ${oldStatus || 'none'} → ${filteredUpdates.status}`,
        createdAt: new Date(),
        type: 'status_change',
        priority: 'medium',
        status: filteredUpdates.status
      };
      if (updateData.adminId) statusEntry.adminId = updateData.adminId;
      if (updateData.adminName) statusEntry.adminName = updateData.adminName;

      user.notesHistory = user.notesHistory || [];
      user.notesHistory.push(statusEntry);
    }

    // Auto-log agent assignment changes
    if (
      Object.prototype.hasOwnProperty.call(filteredUpdates, 'assignedAgent') &&
      String(filteredUpdates.assignedAgent || '') !== oldAssigned
    ) {
      const assignEntry = {
        title: filteredUpdates.assignedAgent ? 'Agent Assigned' : 'Agent Unassigned',
        note: filteredUpdates.assignedAgent
          ? `Assigned to sales agent (${filteredUpdates.assignedAgent})`
          : 'Unassigned from sales agent',
        createdAt: new Date(),
        type: 'assignment',
        priority: 'low',
        status: filteredUpdates.status || user.status || ''
      };
      if (updateData.adminId) assignEntry.adminId = updateData.adminId;
      if (updateData.adminName) assignEntry.adminName = updateData.adminName;

      user.notesHistory = user.notesHistory || [];
      user.notesHistory.push(assignEntry);
    }

    // Apply updates
    Object.assign(user, filteredUpdates);
    if (
      filteredUpdates.status ||
      filteredUpdates.notes ||
      Object.prototype.hasOwnProperty.call(filteredUpdates, 'assignedAgent') ||
      Object.prototype.hasOwnProperty.call(filteredUpdates, 'nextFollowUpAt')
    ) {
      user.lastActivityAt = new Date();
    }
    await user.save();

    if (filteredUpdates.status || filteredUpdates.kycStatus) {
      try {
        const attributionService = require('./attribution.service');
        attributionService.syncStageFromUser(user, updateData.adminId || null).catch(() => {});
      } catch (_) {}
    }

    return await User.findById(userId).populate('assignedAgent', 'firstName lastName phoneNumber email');
  }

  async completeProfile(userId, profileData) {
    const { firstName, lastName, addressType, address, source, deepLinkUrl, permissions } = profileData;

    if (!firstName || !lastName || !addressType || !address) {
      throw new Error('All profile fields are required');
    }

    const updateFields = {
      firstName,
      lastName,
      addressType,
      address,
      source: source || 'App',
      deepLinkUrl: deepLinkUrl || null,
      isProfileComplete: true,
      isVerified: true
    };

    if (permissions) {
      updateFields.permissions = permissions;
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { $set: updateFields },
      { new: true, runValidators: true }
    );

    if (!user) {
      throw new Error('User not found');
    }

    return user;
  }
  async submitKyc(userId, kycData, keepVerified = false) {
    const { userType, shopName, gstNumber, licenceImage, shopImage } = kycData;

    if (!userType) {
      throw new Error('User type is required');
    }

    if (!shopName) {
      throw new Error('Shop name is required');
    }

    if (!licenceImage || typeof licenceImage !== 'string' || licenceImage.trim() === '') {
      throw new Error('Licence image is required');
    }

    if (!shopImage || typeof shopImage !== 'string' || shopImage.trim() === '') {
      throw new Error('Shop image is required');
    }

    const user = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          userType,
          shopName,
          gstNumber,
          licenceImage,
          shopImage,
          kycStatus: keepVerified ? 'verified' : 'processing',
          isKycComplete: keepVerified ? true : false
        }
      },
      { new: true, runValidators: true }
    );

    if (!user) {
      throw new Error('User not found');
    }

    return user;
  }
  async addShippingAddress(userId, addressData) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    // If this is the first address, make it default
    if (user.shippingAddresses.length === 0) {
      addressData.isDefault = true;
    } else if (addressData.isDefault) {
      // If setting a new default, unset others
      user.shippingAddresses.forEach(addr => addr.isDefault = false);
    }

    user.shippingAddresses.push(addressData);
    await user.save();
    return user;
  }

  async deleteShippingAddress(userId, addressId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const addressIndex = user.shippingAddresses.findIndex(addr => addr._id.toString() === addressId);
    if (addressIndex === -1) throw new Error('Address not found');

    const wasDefault = user.shippingAddresses[addressIndex].isDefault;
    user.shippingAddresses.splice(addressIndex, 1);

    // If we deleted the default address, make the first remaining one default
    if (wasDefault && user.shippingAddresses.length > 0) {
      user.shippingAddresses[0].isDefault = true;
    }

    await user.save();
    return user;
  }

  async setDefaultAddress(userId, addressId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    user.shippingAddresses.forEach(addr => {
      addr.isDefault = addr._id.toString() === addressId;
    });

    await user.save();
    return user;
  }

  async updateFcmToken(userId, fcmToken) {
    const user = await User.findByIdAndUpdate(
      userId,
      { $set: { fcmToken } },
      { new: true }
    );
    if (!user) throw new Error('User not found');
    return user;
  }

  async updateKycStatus(userId, status, reason = '') {
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid User ID');
    }

    const isVerified = status === 'verified';

    const updateData = {
      kycStatus: status,
      isKycComplete: isVerified,
      isVerified: isVerified,
      status: isVerified ? 'verified' : (status === 'rejected' ? 'rejected' : status)
    };

    if (isVerified) {
      updateData.kycApprovedAt = new Date();
      updateData.isProfileComplete = true;
    }

    if (status === 'rejected') {
      updateData.kycRejectedAt = new Date();
      updateData.kycReason = reason;
      updateData.reason = reason;
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { $set: updateData },
      { new: true, runValidators: false } // Bypasses strict full-document validation for speed and robustness
    );

    if (!user) throw new Error('User not found');

    try {
      const attributionService = require('./attribution.service');
      attributionService.syncStageFromUser(user).catch(() => {});
    } catch (_) {}

    // Trigger Notification safely (Non-blocking background task)
    try {
      let title = "KYC Update 📄";
      let body = "";

      if (status === 'verified') {
        body = "Congratulations! Your KYC has been verified. You can now place orders.";
      } else if (status === 'rejected') {
        body = `KYC Rejected. ${reason || "Please check your documents and re-upload."}`;
      } else {
        body = `Your KYC status has been updated to: ${status}`;
      }

      notificationService.sendUtilityNotification(
        userId,
        title,
        body,
        '/profile'
      ).catch(err => console.error("[Notification] Service error:", err.message));
    } catch (notifyErr) {
      console.error("[Notification] Setup error:", notifyErr.message);
    }

    return user;
  }

  async assignAgent(userId, agentId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    if (agentId) {
      const agent = await User.findById(agentId).select('role firstName lastName phoneNumber email').lean();
      if (!agent) throw new Error('Agent not found');
      if (agent.role !== 'sales') {
        throw new Error('Assigned user must be a sales agent');
      }
      user.assignedAgent = agentId;
      user.assignedAt = new Date();

      // When assigned to a sales agent, a 'prospect' lead becomes 'new'
      if (user.status === 'prospect') {
        user.status = 'new';
      }
    } else {
      user.assignedAgent = null;
      user.assignedAt = null;
    }

    await user.save();

    return await User.findById(userId).populate('assignedAgent', 'firstName lastName phoneNumber email');
  }

  async bulkAssignAgent(userIds, agentId) {
    if (!Array.isArray(userIds) || userIds.length === 0) {
      throw new Error('userIds must be a non-empty array');
    }

    let agent = null;
    if (agentId) {
      agent = await User.findById(agentId).select('role firstName lastName phoneNumber email').lean();
      if (!agent) throw new Error('Agent not found');
      if (agent.role !== 'sales') {
        throw new Error('Assigned user must be a sales agent');
      }
    }

    const now = new Date();
    const updateFields = agentId
      ? { assignedAgent: agentId, assignedAt: now }
      : { assignedAgent: null, assignedAt: null };

    const result = await User.updateMany(
      { _id: { $in: userIds } },
      { $set: updateFields }
    );

    // Promote 'prospect' leads to 'new' when assigned to a sales agent
    if (agentId) {
      await User.updateMany(
        { _id: { $in: userIds }, status: 'prospect' },
        { $set: { status: 'new' } }
      );
    }

    return {
      modifiedCount: result.modifiedCount ?? result.nModified ?? userIds.length,
      matchedCount: result.matchedCount ?? result.n ?? userIds.length,
      agent
    };
  }

  async createSalesAgent(agentData) {
    const { firstName, lastName, email, phoneNumber, password, monthlyTarget, permissions, myoperator, role } = agentData;

    if (!firstName || !lastName || !email || !phoneNumber || !password) {
      throw new Error('All fields (first name, last name, email, phone number, password) are required');
    }

    const targetRole = role === 'marketing' ? 'marketing' : 'sales';

    // Check if user already exists with email or phone number
    const existingEmail = await User.findOne({ email });
    if (existingEmail) throw new Error('Email already registered');

    const existingPhone = await User.findOne({ phoneNumber });
    if (existingPhone) throw new Error('Phone number already registered');

    const { hashData } = require('../utils/hash');
    const hashedPassword = await hashData(password);

    const user = await User.create({
      firstName,
      lastName,
      email,
      phoneNumber,
      password: hashedPassword,
      monthlyTarget: monthlyTarget || 500000,
      role: targetRole,
      isVerified: true,
      isProfileComplete: true,
      ...(permissions ? { permissions } : {}),
      myoperator: targetRole === 'sales' ? myoperator === true : false
    });

    return user;
  }

  async updateSalesAgent(agentId, updateData) {
    const { firstName, lastName, email, phoneNumber, password, monthlyTarget, permissions, myoperator, role } = updateData;

    const user = await User.findById(agentId);
    if (!user) throw new Error('Team member not found');
    if (user.role !== 'sales' && user.role !== 'marketing') throw new Error('User is not a sales or marketing team member');

    // Check email unique if changed
    if (email && email !== user.email) {
      const existingEmail = await User.findOne({ email });
      if (existingEmail) throw new Error('Email already registered');
      user.email = email;
    }

    // Check phone unique if changed
    if (phoneNumber && phoneNumber !== user.phoneNumber) {
      const existingPhone = await User.findOne({ phoneNumber });
      if (existingPhone) throw new Error('Phone number already registered');
      user.phoneNumber = phoneNumber;
    }

    if (firstName) user.firstName = firstName;
    if (lastName) user.lastName = lastName;
    if (monthlyTarget !== undefined) user.monthlyTarget = monthlyTarget;
    if (permissions !== undefined) user.permissions = permissions;
    if (myoperator !== undefined) user.myoperator = Boolean(myoperator);
    if (role === 'sales' || role === 'marketing') user.role = role;

    if (password && password.trim() !== '') {
      const { hashData } = require('../utils/hash');
      user.password = await hashData(password);
    }

    await user.save();
    return user;
  }

  async deleteSalesAgent(agentId) {
    const user = await User.findById(agentId);
    if (!user) throw new Error('Team member not found');
    if (user.role !== 'sales' && user.role !== 'marketing') throw new Error('User is not a sales or marketing team member');

    // Unassign this agent from any leads or dealers they are assigned to
    await User.updateMany({ assignedAgent: agentId }, { $set: { assignedAgent: null } });

    await User.findByIdAndDelete(agentId);

    // Invalidate sessions
    try {
      const tokenService = require('./token.service');
      await tokenService.deleteAllSessions(agentId);
    } catch (sessionErr) {
      console.error('[Session Invalidation Error] Failed to delete sales agent sessions:', sessionErr.message);
    }

    return true;
  }

  async deleteUser(userId, adminId = null, adminName = null) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    // We only allow deleting users with role 'user' through this method
    // Sales agents have their own delete method
    if (user.role !== 'user') throw new Error('Cannot delete this type of user here');
    if (user.isDeleted) throw new Error('User is already deleted');

    // Soft delete: suffix phoneNumber and email with _deleted_<timestamp>
    const suffix = `_deleted_${Date.now()}`;
    if (user.phoneNumber) {
      user.phoneNumber = user.phoneNumber + suffix;
    }
    if (user.email) {
      user.email = user.email + suffix;
    }

    user.isDeleted = true;
    user.deletedAt = new Date();

    if (adminId) user.deletedByAdminId = adminId;
    if (adminName) user.deletedByAdminName = adminName;

    await user.save();

    // Invalidate sessions
    try {
      const tokenService = require('./token.service');
      await tokenService.deleteAllSessions(userId);
    } catch (sessionErr) {
      console.error('[Session Invalidation Error] Failed to delete user sessions:', sessionErr.message);
    }

    // Sync Contact & Conversation deletion status
    try {
      const Contact = require('../models/Contact');
      const Conversation = require('../models/Conversation');
      const { normalizeIndianPhone, getPhoneQueryVariants } = require('../utils/phone');
      const rawPhone = (user.phoneNumber || '').replace(/_deleted_\d+$/, '');
      const clean10 = normalizeIndianPhone(rawPhone);
      const variants = getPhoneQueryVariants(clean10);
      if (variants.length > 0) {
        await Contact.updateMany(
          { phone: { $in: variants } },
          { $set: { isDeleted: true }, $addToSet: { tags: 'deleted' } }
        );
        const contactDocs = await Contact.find({ phone: { $in: variants } }).select('_id');
        if (contactDocs.length > 0) {
          const cIds = contactDocs.map(c => c._id);
          await Conversation.updateMany(
            { contactId: { $in: cIds } },
            { $set: { isDeleted: true } }
          );
        }
      }
    } catch (syncErr) {
      console.warn('[deleteUser] Contact/Conversation sync error:', syncErr.message);
    }

    return true;
  }

  async restoreUser(userId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');
    if (!user.isDeleted) throw new Error('User is not deleted');

    // Strip suffix: _deleted_<timestamp>
    let restoredPhone = user.phoneNumber;
    let restoredEmail = user.email;

    const deleteRegex = /_deleted_\d+$/;
    if (restoredPhone && deleteRegex.test(restoredPhone)) {
      restoredPhone = restoredPhone.replace(deleteRegex, '');
    }
    if (restoredEmail && deleteRegex.test(restoredEmail)) {
      restoredEmail = restoredEmail.replace(deleteRegex, '');
    }

    // Check unique constraints
    if (restoredPhone) {
      const existingPhone = await User.findOne({ phoneNumber: restoredPhone, isDeleted: { $ne: true } });
      if (existingPhone) {
        throw new Error('Cannot restore: Phone number is already in use by an active user');
      }
    }
    if (restoredEmail) {
      const existingEmail = await User.findOne({ email: restoredEmail, isDeleted: { $ne: true } });
      if (existingEmail) {
        throw new Error('Cannot restore: Email is already in use by an active user');
      }
    }

    user.phoneNumber = restoredPhone;
    user.email = restoredEmail;
    user.isDeleted = false;
    user.deletedAt = undefined;
    user.deletedByAdminId = undefined;
    user.deletedByAdminName = undefined;
    await user.save();

    // Sync Contact & Conversation restoration status
    try {
      const Contact = require('../models/Contact');
      const Conversation = require('../models/Conversation');
      const { normalizeIndianPhone, getPhoneQueryVariants } = require('../utils/phone');
      const clean10 = normalizeIndianPhone(restoredPhone);
      const variants = getPhoneQueryVariants(clean10);
      if (variants.length > 0) {
        await Contact.updateMany(
          { phone: { $in: variants } },
          { $set: { isDeleted: false }, $pull: { tags: 'deleted' } }
        );
        const contactDocs = await Contact.find({ phone: { $in: variants } }).select('_id');
        if (contactDocs.length > 0) {
          const cIds = contactDocs.map(c => c._id);
          await Conversation.updateMany(
            { contactId: { $in: cIds } },
            { $set: { isDeleted: false } }
          );
        }
      }
    } catch (syncErr) {
      console.warn('[restoreUser] Contact/Conversation sync error:', syncErr.message);
    }

    return user;
  }

  async permanentlyDeleteUser(userId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    if (user.role !== 'user') throw new Error('Cannot delete this type of user here');

    // Clean up related data
    const Cart = require('../models/Cart');
    const Favourite = require('../models/Favourite');
    const Notification = require('../models/Notification');

    await Promise.all([
      Cart.deleteMany({ user: userId }),
      Favourite.deleteMany({ user: userId }),
      Notification.deleteMany({ user: userId })
    ]);

    await User.findByIdAndDelete(userId);

    // Invalidate sessions
    try {
      const tokenService = require('./token.service');
      await tokenService.deleteAllSessions(userId);
    } catch (sessionErr) {
      console.error('[Session Invalidation Error] Failed to delete user sessions:', sessionErr.message);
    }

    return true;
  }

  async getDailyLeadStats({ dateStr, agentId = null }) {
    // Parse the date string the client sends as an IST (UTC+5:30) calendar date.
    // Cloud Run servers run in UTC, so we must compute the day boundaries manually
    // using the IST offset (+5h30m = +19800 seconds = +19800000 ms).
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // 5 hours 30 minutes in ms

    let targetDateStr = dateStr;
    if (!targetDateStr) {
      // Default to today in IST
      const nowIST = new Date(Date.now() + IST_OFFSET_MS);
      const y = nowIST.getUTCFullYear();
      const m = String(nowIST.getUTCMonth() + 1).padStart(2, '0');
      const d = String(nowIST.getUTCDate()).padStart(2, '0');
      targetDateStr = `${y}-${m}-${d}`;
    }

    // Parse YYYY-MM-DD and treat it as IST midnight
    const [year, month, day] = targetDateStr.split('-').map(Number);
    // IST midnight = UTC midnight minus 5h30m
    const startOfDay = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS);
    const endOfDay   = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - IST_OFFSET_MS);

    // Get all active sales agents
    const salesAgents = await User.find({
      role: 'sales',
      isDeleted: { $ne: true }
    }).select('_id firstName lastName phoneNumber email');

    // Query leads that were newly assigned within the date window
    const assignedLeadsQuery = {
      isDeleted: { $ne: true },
      assignedAgent: agentId ? agentId : { $ne: null },
      assignedAt: { $gte: startOfDay, $lte: endOfDay }
    };
    const assignedLeadsOnDate = await User.find(assignedLeadsQuery)
      .select('_id assignedAgent firstName lastName phoneNumber status kycStatus createdAt assignedAt');

    // Query KYC verified dealers within the date window
    const kycApprovedQuery = {
      isDeleted: { $ne: true },
      kycStatus: 'verified',
      kycApprovedAt: { $gte: startOfDay, $lte: endOfDay }
    };
    if (agentId) kycApprovedQuery.assignedAgent = agentId;

    const kycApprovedOnDate = await User.find(kycApprovedQuery)
      .select('_id assignedAgent firstName lastName shopName status kycStatus createdAt kycApprovedAt');

    // Query deleted leads within the date window
    const deletedLeadsQuery = {
      isDeleted: true,
      deletedAt: { $gte: startOfDay, $lte: endOfDay }
    };
    if (agentId) deletedLeadsQuery.assignedAgent = agentId;

    const deletedLeadsOnDate = await User.find(deletedLeadsQuery)
      .select('_id assignedAgent firstName lastName phoneNumber createdAt deletedAt');

    const totalTeamAssigned = assignedLeadsOnDate.length;
    const totalTeamKycApproved = kycApprovedOnDate.length;
    const totalTeamDeleted = deletedLeadsOnDate.length;

    // Enrich daily agent reporting with Calls, Leads Worked, Untouched New Backlog, and Orders/GMV
    const CallLog = require('../models/CallLog');
    const LeadStageEvent = require('../models/LeadStageEvent');
    const Order = require('../models/Order');
    const mongoose = require('mongoose');
    const targetAgentObjId = agentId && mongoose.Types.ObjectId.isValid(agentId)
      ? new mongoose.Types.ObjectId(agentId)
      : null;

    const [callAgg, stageAgg, untouchedAgg, orderRows] = await Promise.all([
      CallLog.aggregate([
        {
          $match: {
            createdAt: { $gte: startOfDay, $lte: endOfDay },
            agentId: targetAgentObjId ? targetAgentObjId : { $ne: null }
          }
        },
        {
          $group: {
            _id: '$agentId',
            callsTotal: { $sum: 1 },
            callsAnswered: {
              $sum: { $cond: [{ $eq: ['$status', 'answered'] }, 1, 0] }
            },
            talkSeconds: { $sum: { $ifNull: ['$durationSeconds', 0] } }
          }
        }
      ]),
      LeadStageEvent.aggregate([
        {
          $match: {
            changedAt: { $gte: startOfDay, $lte: endOfDay },
            agent: targetAgentObjId ? targetAgentObjId : { $ne: null }
          }
        },
        {
          $group: {
            _id: { agent: '$agent', lead: '$lead' }
          }
        },
        {
          $group: {
            _id: '$_id.agent',
            leadsWorkedInDay: { $sum: 1 }
          }
        }
      ]),
      User.aggregate([
        {
          $match: {
            role: 'user',
            isDeleted: { $ne: true },
            kycStatus: { $ne: 'verified' },
            currentStage: 'New',
            assignedAgent: targetAgentObjId ? targetAgentObjId : { $ne: null }
          }
        },
        {
          $group: {
            _id: '$assignedAgent',
            untouchedNewCount: { $sum: 1 }
          }
        }
      ]),
      Order.find({
        orderStatus: { $ne: 'Cancelled' },
        status: { $ne: 'cancelled' },
        $or: [
          { placedAt: { $gte: startOfDay, $lte: endOfDay } },
          { placedAt: { $exists: false }, createdAt: { $gte: startOfDay, $lte: endOfDay } }
        ]
      })
        .select('createdBy totalAmount user')
        .populate('user', 'assignedAgent')
        .lean()
    ]);

    const callMap = new Map(callAgg.map(c => [String(c._id), c]));
    const workedMap = new Map(stageAgg.map(s => [String(s._id), s.leadsWorkedInDay]));
    const untouchedMap = new Map(untouchedAgg.map(u => [String(u._id), u.untouchedNewCount]));
    const orderMap = new Map();

    for (const o of orderRows) {
      const ownerId = o.createdBy
        ? String(o.createdBy)
        : (o.user?.assignedAgent ? String(o.user.assignedAgent) : null);
      if (!ownerId) continue;
      if (agentId && ownerId !== String(agentId)) continue;
      const prev = orderMap.get(ownerId) || { ordersInDay: 0, gmvInDay: 0 };
      prev.ordersInDay += 1;
      prev.gmvInDay += Number(o.totalAmount || 0);
      orderMap.set(ownerId, prev);
    }

    let totalCallsAll = 0;
    let totalCallsAnswered = 0;
    let totalLeadsWorked = 0;
    let totalUntouchedNew = 0;
    let totalOrdersInDay = 0;
    let totalGmvInDay = 0;

    // Agent breakdown calculation - only include other agents for admins
    let agentBreakdown = [];
    if (!agentId) {
      agentBreakdown = salesAgents.map(agent => {
        const agentIdStr = String(agent._id);
        const assignedCount = assignedLeadsOnDate.filter(
          lead => lead.assignedAgent && String(lead.assignedAgent) === agentIdStr
        ).length;
        const kycApprovedCount = kycApprovedOnDate.filter(
          dealer => dealer.assignedAgent && String(dealer.assignedAgent) === agentIdStr
        ).length;
        const deletedCount = deletedLeadsOnDate.filter(
          lead => lead.assignedAgent && String(lead.assignedAgent) === agentIdStr
        ).length;

        const cStats = callMap.get(agentIdStr) || { callsTotal: 0, callsAnswered: 0, talkSeconds: 0 };
        const leadsWorkedInDay = workedMap.get(agentIdStr) || 0;
        const untouchedNewCount = untouchedMap.get(agentIdStr) || 0;
        const oStats = orderMap.get(agentIdStr) || { ordersInDay: 0, gmvInDay: 0 };

        totalCallsAll += cStats.callsTotal;
        totalCallsAnswered += cStats.callsAnswered;
        totalLeadsWorked += leadsWorkedInDay;
        totalUntouchedNew += untouchedNewCount;
        totalOrdersInDay += oStats.ordersInDay;
        totalGmvInDay += oStats.gmvInDay;

        const conversionRate = assignedCount > 0
          ? ((kycApprovedCount / assignedCount) * 100).toFixed(1) + '%'
          : '0.0%';

        return {
          agentId: agentIdStr,
          agentName: `${agent.firstName || ''} ${agent.lastName || ''}`.trim() || agent.phoneNumber || 'Sales Agent',
          phoneNumber: agent.phoneNumber || '',
          email: agent.email || '',
          assignedInDay: assignedCount,
          kycApprovedInDay: kycApprovedCount,
          deletedInDay: deletedCount,
          callsTotal: cStats.callsTotal,
          callsAnswered: cStats.callsAnswered,
          talkSeconds: cStats.talkSeconds,
          leadsWorkedInDay,
          untouchedNewCount,
          ordersInDay: oStats.ordersInDay,
          gmvInDay: Math.round(oStats.gmvInDay),
          conversionRate
        };
      });
    }

    let agentStats = null;
    if (agentId) {
      const aidStr = String(agentId);
      const cStats = callMap.get(aidStr) || { callsTotal: 0, callsAnswered: 0, talkSeconds: 0 };
      const leadsWorkedInDay = workedMap.get(aidStr) || 0;
      const untouchedNewCount = untouchedMap.get(aidStr) || 0;
      const oStats = orderMap.get(aidStr) || { ordersInDay: 0, gmvInDay: 0 };

      totalCallsAll = cStats.callsTotal;
      totalCallsAnswered = cStats.callsAnswered;
      totalLeadsWorked = leadsWorkedInDay;
      totalUntouchedNew = untouchedNewCount;
      totalOrdersInDay = oStats.ordersInDay;
      totalGmvInDay = oStats.gmvInDay;

      // Calculate individual stats directly since we filtered assignedLeadsOnDate etc above
      agentStats = {
        agentId: aidStr,
        agentName: 'Your Stats',
        assignedInDay: totalTeamAssigned,
        kycApprovedInDay: totalTeamKycApproved,
        deletedInDay: totalTeamDeleted,
        callsTotal: cStats.callsTotal,
        callsAnswered: cStats.callsAnswered,
        talkSeconds: cStats.talkSeconds,
        leadsWorkedInDay,
        untouchedNewCount,
        ordersInDay: oStats.ordersInDay,
        gmvInDay: Math.round(oStats.gmvInDay),
        conversionRate: totalTeamAssigned > 0
          ? ((totalTeamKycApproved / totalTeamAssigned) * 100).toFixed(1) + '%'
          : '0.0%'
      };
    }

    // All-time complete database counts for Master Analytics Hub
    // If agentId is provided, we filter these counts to only include users assigned to that agent
    const allTimeFilter = {
      role: 'user',
      isDeleted: { $ne: true }
    };
    if (agentId) {
      allTimeFilter.assignedAgent = agentId;
    }

    const totalAllTimeUnassignedLeads = agentId ? 0 : await User.countDocuments({
      ...allTimeFilter,
      kycStatus: { $ne: 'verified' },
      $or: [
        { assignedAgent: null },
        { assignedAgent: { $exists: false } }
      ]
    });

    const totalAllTimeAssignedLeads = await User.countDocuments({
      ...allTimeFilter,
      kycStatus: { $ne: 'verified' },
      assignedAgent: agentId ? agentId : { $ne: null, $exists: true }
    });

    const totalAllTimeKycPendingLeads = await User.countDocuments({
      ...allTimeFilter,
      kycStatus: { $in: ['pending', 'submitted', 'processing'] }
    });

    const totalAllTimeVerifiedDealers = await User.countDocuments({
      ...allTimeFilter,
      kycStatus: 'verified'
    });

    const totalAllTimeDeletedLeads = await User.countDocuments({
      role: 'user',
      isDeleted: true,
      ...(agentId ? { assignedAgent: agentId } : {})
    });

    const totalAllTimeDeletedDealers = await User.countDocuments({
      role: 'dealer',
      isDeleted: true,
      ...(agentId ? { assignedAgent: agentId } : {})
    });

    // TRUE registrations today
    // For agents, "Registered Today" typically refers to leads assigned to them today
    const totalRegisteredToday = await User.countDocuments({
      role: 'user',
      createdAt: { $gte: startOfDay, $lte: endOfDay },
      ...(agentId ? { assignedAgent: agentId } : {})
    });

    // How many of today's registrations are currently soft-deleted
    const registeredTodayNowDeleted = await User.countDocuments({
      role: 'user',
      isDeleted: true,
      createdAt: { $gte: startOfDay, $lte: endOfDay },
      ...(agentId ? { assignedAgent: agentId } : {})
    });

    // Lifecycle Funnel, SLA Alerts & Velocity (all-time / rolling 30d)
    const now = new Date();
    const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const cutoff48h = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date(now);
    todayEnd.setHours(23, 59, 59, 999);

    const agentScopeFilter = targetAgentObjId ? { assignedAgent: targetAgentObjId } : {};

    const [
      funnelAgg,
      untouchedNewOver24h,
      stalledLeadsOver48h,
      dueFollowUpsToday,
      overdueFollowUps,
      dormantDealers30d,
      velocityUsers,
      firstContactEvents
    ] = await Promise.all([
      User.aggregate([
        { $match: { role: 'user', isDeleted: { $ne: true }, ...agentScopeFilter } },
        { $group: { _id: { $ifNull: ['$currentStage', 'New'] }, count: { $sum: 1 } } }
      ]),
      User.countDocuments({
        role: 'user',
        isDeleted: { $ne: true },
        kycStatus: { $ne: 'verified' },
        currentStage: 'New',
        createdAt: { $lt: cutoff24h },
        ...agentScopeFilter
      }),
      User.countDocuments({
        role: 'user',
        isDeleted: { $ne: true },
        kycStatus: { $ne: 'verified' },
        currentStage: { $in: ['Contacted', 'Interested', 'KYC submitted'] },
        $or: [
          { lastActivityAt: { $lt: cutoff48h } },
          { lastActivityAt: null, updatedAt: { $lt: cutoff48h } }
        ],
        ...agentScopeFilter
      }),
      User.countDocuments({
        role: 'user',
        isDeleted: { $ne: true },
        nextFollowUpAt: { $gte: todayStart, $lte: todayEnd },
        ...agentScopeFilter
      }),
      User.countDocuments({
        role: 'user',
        isDeleted: { $ne: true },
        nextFollowUpAt: { $lt: todayStart },
        ...agentScopeFilter
      }),
      User.countDocuments({
        role: 'user',
        isDeleted: { $ne: true },
        kycStatus: 'verified',
        $or: [
          { lastOrderAt: { $lt: cutoff30d } },
          { lastOrderAt: null, firstOrderAt: { $lt: cutoff30d } },
          { lastOrderAt: null, firstOrderAt: null, kycApprovedAt: { $lt: cutoff30d } }
        ],
        ...agentScopeFilter
      }),
      User.find({
        role: 'user',
        isDeleted: { $ne: true },
        kycApprovedAt: { $gte: cutoff30d },
        ...agentScopeFilter
      })
        .select('createdAt kycApprovedAt firstOrderAt')
        .limit(500)
        .lean(),
      LeadStageEvent.aggregate([
        { $match: { stage: 'Contacted', changedAt: { $gte: cutoff30d } } },
        { $sort: { changedAt: 1 } },
        { $group: { _id: '$lead', firstContactAt: { $first: '$changedAt' } } },
        { $limit: 500 },
        {
          $lookup: {
            from: 'users',
            localField: '_id',
            foreignField: '_id',
            as: 'u'
          }
        },
        { $unwind: '$u' },
        ...(targetAgentObjId ? [{ $match: { 'u.assignedAgent': targetAgentObjId } }] : []),
        { $project: { createdAt: '$u.createdAt', firstContactAt: 1 } }
      ])
    ]);

    const funnelCounts = {
      New: 0,
      Contacted: 0,
      Interested: 0,
      'KYC submitted': 0,
      'KYC verified': 0,
      'First order': 0,
      'Repeat order': 0,
      Disqualified: 0
    };
    for (const row of funnelAgg) {
      if (row._id && Object.prototype.hasOwnProperty.call(funnelCounts, row._id)) {
        funnelCounts[row._id] = row.count;
      }
    }

    let respSumHrs = 0;
    let respCount = 0;
    for (const ev of firstContactEvents) {
      if (ev.createdAt && ev.firstContactAt) {
        const hrs = (new Date(ev.firstContactAt) - new Date(ev.createdAt)) / (1000 * 60 * 60);
        if (hrs >= 0 && hrs <= 720) {
          respSumHrs += hrs;
          respCount++;
        }
      }
    }

    let kycSumDays = 0;
    let kycCount = 0;
    let actSumDays = 0;
    let actCount = 0;
    for (const u of velocityUsers) {
      if (u.createdAt && u.kycApprovedAt) {
        const d = (new Date(u.kycApprovedAt) - new Date(u.createdAt)) / (1000 * 60 * 60 * 24);
        if (d >= 0 && d <= 365) {
          kycSumDays += d;
          kycCount++;
        }
      }
      if (u.kycApprovedAt && u.firstOrderAt) {
        const d = (new Date(u.firstOrderAt) - new Date(u.kycApprovedAt)) / (1000 * 60 * 60 * 24);
        if (d >= 0 && d <= 365) {
          actSumDays += d;
          actCount++;
        }
      }
    }

    return {
      date: targetDateStr,
      totalAllTimeUnassignedLeads,
      totalAllTimeAssignedLeads,
      totalAllTimeKycPendingLeads,
      totalAllTimeVerifiedDealers,
      totalDeletedLeads: totalAllTimeDeletedLeads,
      totalDeletedDealers: totalAllTimeDeletedDealers,
      // Accurate daily registration counts
      totalRegisteredToday,          // ALL who joined today (active + deleted)
      registeredTodayNowDeleted,     // Subset of above who are soft-deleted
      activeRegisteredToday: totalRegisteredToday - registeredTodayNowDeleted,
      funnelCounts,
      slaAlerts: {
        untouchedNewOver24h,
        stalledLeadsOver48h,
        dueFollowUpsToday,
        overdueFollowUps,
        dormantDealers30d
      },
      velocity: {
        avgFirstResponseHours: respCount > 0 ? Number((respSumHrs / respCount).toFixed(1)) : null,
        avgLeadToDealerDays: kycCount > 0 ? Number((kycSumDays / kycCount).toFixed(1)) : null,
        avgActivationDays: actCount > 0 ? Number((actSumDays / actCount).toFixed(1)) : null
      },
      teamStats: {
        totalAssignedInDay: totalTeamAssigned,
        totalKycApprovedInDay: totalTeamKycApproved,
        totalDeletedInDay: totalTeamDeleted,
        totalCallsInDay: totalCallsAll,
        totalCallsAnsweredInDay: totalCallsAnswered,
        totalLeadsWorkedInDay: totalLeadsWorked,
        totalUntouchedNew: totalUntouchedNew,
        totalOrdersInDay: totalOrdersInDay,
        totalGmvInDay: Math.round(totalGmvInDay)
      },
      agentStats: agentStats || {
        agentId: null,
        agentName: 'All Sales Team',
        assignedInDay: totalTeamAssigned,
        kycApprovedInDay: totalTeamKycApproved,
        deletedInDay: totalTeamDeleted,
        callsTotal: totalCallsAll,
        callsAnswered: totalCallsAnswered,
        leadsWorkedInDay: totalLeadsWorked,
        untouchedNewCount: totalUntouchedNew,
        ordersInDay: totalOrdersInDay,
        gmvInDay: Math.round(totalGmvInDay),
        conversionRate: totalTeamAssigned > 0 
          ? ((totalTeamKycApproved / totalTeamAssigned) * 100).toFixed(1) + '%' 
          : '0.0%'
      },
      agentBreakdown
    };
  }
}

module.exports = new UserService();
