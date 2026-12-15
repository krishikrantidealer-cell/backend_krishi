const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  phoneNumber: {
    type: String,
    unique: true,
    sparse: true,
    trim: true,
    index: true
  },
  email: {
    type: String,
    unique: true,
    sparse: true,
    lowercase: true,
    trim: true,
    index: true
  },
  password: {
    type: String
  },
  isVerified: {
    type: Boolean,
    default: false
  },
  isProfileComplete: {
    type: Boolean,
    default: false
  },
  firstName: {
    type: String,
    trim: true
  },
  lastName: {
    type: String,
    trim: true
  },
  profileImage: {
    type: String, // URL to the profile image
    trim: true
  },
  addressType: {
    type: String,
    enum: ['Shop', 'Home', 'Godown', 'Other'],
    default: 'Home'
  },
  address: {
    villageArea: {
      type: String,
      trim: true
    },
    addressLine2: {
      type: String,
      trim: true
    },
    address2: {
      type: String,
      trim: true
    },
    cityTehsil: {
      type: String,
      trim: true
    },
    state: {
      type: String,
      trim: true
    },
    pincode: {
      type: String,
      trim: true
    }
  },
  role: {
    type: String,
    enum: ['user', 'admin', 'sales', 'marketing'],
    default: 'user'
  },
  // KYC Fields
  userType: {
    type: String,
    enum: ['retailer'],
  },
  shopName: {
    type: String,
    trim: true
  },
  gstNumber: {
    type: String,
    trim: true
  },
  licenceImage: {
    type: String, // URL to the uploaded image
    trim: true
  },
  shopImage: {
    type: String, // URL to the uploaded image
    trim: true
  },
  kycStatus: {
    type: String,
    enum: ['pending', 'submitted', 'processing', 'verified', 'rejected'],
    default: 'pending'
  },
  isKycComplete: {
    type: Boolean,
    default: false
  },
  lastKycReminderSentAt: {
    type: Date
  },
  kycReminderCount: {
    type: Number,
    default: 0
  },
  lastMarketingNotificationSentAt: {
    type: Date,
    index: true
  },
  lastMarketingSegment: {
    type: String,
    trim: true
  },
  lastFirstOrderSentAt: {
    type: Date
  },
  last530PMSentAt: {
    type: Date
  },
  last8PMSentAt: {
    type: Date
  },
  lastActiveBuyerSentAt: {
    type: Date
  },
  lastVipSentAt: {
    type: Date
  },
  lastRepeatReminderSentAt: {
    type: Date
  },
  lastWinBackSentAt: {
    type: Date
  },

  lastWhatsappSentAt: {
    type: Date,
    index: true
  },
  whatsappSequence: {
    type: Number,
    default: 0
  },
  lastWhatsappType: {
    type: String
  },
  assignedAgent: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  assignedAt: {
    type: Date,
    default: null
  },
  kycApprovedAt: {
    type: Date,
    default: null
  },
  source: {
    type: String,
    default: 'App'
  },
  sourceChannel: {
    type: String,
    enum: ['lead_form', 'ctwa', 'app_install', 'organic', 'sales_referral', 'panel', 'unknown'],
    default: 'unknown',
    index: true
  },
  metaLeadId: {
    type: String,
    trim: true,
    index: true
  },
  metaCampaignId: {
    type: String,
    trim: true,
    index: true
  },
  metaAdsetId: {
    type: String,
    trim: true
  },
  metaAdId: {
    type: String,
    trim: true
  },
  metaFormId: {
    type: String,
    trim: true
  },
  ctwaClid: {
    type: String,
    trim: true,
    index: true
  },
  businessType: {
    type: String,
    trim: true
  },
  leadQuality: {
    type: String,
    enum: ['qualified', 'low_intent', 'unqualified', 'unknown'],
    default: 'unknown',
    index: true
  },
  currentStage: {
    type: String,
    enum: [
      'New',
      'Contacted',
      'Interested',
      'KYC submitted',
      'KYC verified',
      'First order',
      'Repeat order',
      'Disqualified'
    ],
    default: 'New',
    index: true
  },
  disqualificationReason: {
    type: String,
    trim: true
  },
  firstTouchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'LeadTouch'
  },
  firstOrderAt: {
    type: Date
  },
  lastOrderAt: {
    type: Date,
    index: true
  },
  lastActivityAt: {
    type: Date,
    index: true
  },
  nextFollowUpAt: {
    type: Date,
    index: true
  },
  deepLinkUrl: {
    type: String,
    default: null
  },
  utmSource: {
    type: String,
    trim: true,
    default: null
  },
  utmMedium: {
    type: String,
    trim: true,
    default: null
  },
  utmCampaign: {
    type: String,
    trim: true,
    default: null
  },
  utmTerm: {
    type: String,
    trim: true,
    default: null
  },
  utmContent: {
    type: String,
    trim: true,
    default: null
  },
  shippingAddresses: [{
    name: { type: String, required: true, trim: true },
    villageArea: { type: String, required: true, trim: true },
    addressLine2: { type: String, trim: true },
    address2: { type: String, trim: true },
    cityTehsil: { type: String, required: true, trim: true },
    state: { type: String, trim: true },
    pincode: { type: String, required: true, trim: true },
    phoneNumber: { type: String, required: true, trim: true },
    isDefault: { type: Boolean, default: false }
  }],
  fcmToken: {
    type: String,
    trim: true
  },
  isBlocked: {
    type: Boolean,
    default: false
  },
  permissions: {
    type: mongoose.Schema.Types.Mixed,
    default: () => ({
      lead: { create: true, update: true, reassign: false, delete: true, viewUnassigned: false },
      dealer: { create: true, update: true, reassign: false, delete: true, viewUnassigned: false }
    })
  },
  monthlyTarget: {
    type: Number,
    default: 500000
  },
  // Dynamic MyOperator Access Toggle (Sales Agents with MyOperator enabled)
  myoperator: {
    type: Boolean,
    default: false,
    index: true
  },
  // Dedicated MyOperator Agent Account Configuration (DID, VID, Extension, Credentials)
  myoperatorConfig: {
    did: { type: String, trim: true, index: true }, // Dedicated Inward/Outward Number (e.g. 9112345678)
    vid: { type: String, trim: true, index: true }, // Virtual ID / Extension (e.g. 101, 102)
    extension: { type: String, trim: true },
    uuid: { type: String, trim: true },
    userId: { type: String, trim: true },
    publicIvrId: { type: String, trim: true },
    apiKey: { type: String, trim: true },
    secretKey: { type: String, trim: true },
    token: { type: String, trim: true },
    companyId: { type: String, trim: true },
    wabaPhoneNumberId: { type: String, trim: true }, // Dedicated WhatsApp Phone ID if applicable
    receiveCalls: { type: Boolean, default: true }
  },
  isAvailableForCalls: {
    type: Boolean,
    default: true
  },
  status: {
    type: String,
    default: 'prospect'
  },
  notes: {
    type: String,
    default: ''
  },
  preferredLanguage: {
    type: String,
    enum: ['en', 'hi', 'ta', 'te', 'mr', 'kn'],
    default: 'en',
    index: true
  },
  notesHistory: [{
    title: { type: String },
    note: { type: String, required: true },
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    adminName: { type: String },
    createdAt: { type: Date, default: Date.now },
    author: { type: String },
    timestamp: { type: String },
    type: {
      type: String,
      enum: ['general', 'call', 'meeting', 'followup', 'quote', 'issue', 'call_disposition', 'status_change', 'assignment'],
      default: 'general'
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high'],
      default: 'medium'
    },
    status: { type: String }
  }],
  isDeleted: {
    type: Boolean,
    default: false,
    index: true
  },
  deletedAt: {
    type: Date
  },
  deletedByAdminId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  deletedByAdminName: {
    type: String
  },
  isPanelCreated: {
    type: Boolean,
    default: false,
    index: true
  },
  createdVia: {
    type: String,
    enum: ['panel', 'app', 'bulk_upload', 'lead_conversion', 'other'],
    default: 'app',
    index: true
  },
  createdByAdminId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  createdByAdminName: {
    type: String
  },
  createdByRole: {
    type: String
  }
}, {
  timestamps: true
});

// Performance Indexes for fast Admin Panel Lead & Dealer filtering
userSchema.index({ role: 1, kycStatus: 1, isDeleted: 1 });
userSchema.index({ assignedAgent: 1, isDeleted: 1 });
userSchema.index({ assignedAgent: 1, isDeleted: 1, createdAt: -1 });
userSchema.index({ role: 1, isDeleted: 1, createdAt: -1 });
userSchema.index({ assignedAt: 1 });
userSchema.index({ kycApprovedAt: 1 });
userSchema.index({ deletedAt: 1 });
userSchema.index({ kycStatus: 1, createdAt: 1 });
userSchema.index({ createdAt: -1 });

const User = mongoose.model('User', userSchema);

module.exports = User;
