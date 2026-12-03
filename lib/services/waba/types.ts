// Tipe payload webhook WhatsApp Cloud API (field `messages`).
// Referensi: developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples

export interface WabaWebhookPayload {
  object: string
  entry?: WabaEntry[]
}

export interface WabaEntry {
  /** WABA ID — KECUALI event PARTNER_* di `account_update`: portofolio bisnis partner. */
  id: string
  changes?: WabaChange[]
}

export interface WabaChange {
  field: string // 'messages' | 'message_template_status_update' | ...
  value?: WabaChangeValue
}

export interface WabaChangeValue {
  messaging_product?: string
  metadata?: {
    display_phone_number?: string
    phone_number_id?: string
  }
  contacts?: WabaContact[]
  messages?: WabaInboundMessage[]
  statuses?: WabaStatusUpdate[]
  errors?: WabaError[]
  /** Coexistence (smb_message_echoes): pesan yang dikirim owner dari WA Business App. */
  message_echoes?: WabaMessageEcho[]
  /** Coexistence (history): chunk riwayat chat dari WA Business App. */
  history?: WabaHistoryEntry[]
  /** Coexistence (smb_app_state_sync): kontak dari WA Business App. */
  state_sync?: WabaStateSyncItem[]
}

/** Isi `account_update` yang dipakai hulao (dok Meta webhooks/reference/account_update). */
export interface WabaAccountUpdateValue {
  event?: string
  /** Hanya event PARTNER_*: WABA yang sebenarnya dimaksud. */
  waba_info?: { waba_id?: string; owner_business_id?: string }
  /** DISABLED_UPDATE: DISABLE | REINSTATE | SCHEDULE_FOR_DISABLE. */
  ban_info?: { waba_ban_state?: string }
  /** ACCOUNT_RESTRICTION: daftar pembatasan yang sedang berlaku. */
  restriction_info?: Array<{ restriction_type?: string; expiration?: number }>
}

// ── Coexistence: sync riwayat (webhook field `history`) ──
// Satu webhook = satu chunk; chunk_order bisa datang tidak berurutan; progress
// 100 = selesai. phase 0 = hari 0-1, 1 = hari 1-90, 2 = hari 90-180.
export interface WabaHistoryMessage extends WabaInboundMessage {
  to?: string
  /** Status pesan saat itu: DELIVERED | ERROR | PENDING | PLAYED | READ | SENT */
  history_context?: { status?: string }
}

export interface WabaHistoryThread {
  /** wa_id customer (digit murni). */
  id: string
  messages?: WabaHistoryMessage[]
}

export interface WabaHistoryEntry {
  metadata?: { phase?: number; chunk_order?: number; progress?: number }
  threads?: WabaHistoryThread[]
  /** 2593109 = user menolak berbagi riwayat di HP. */
  errors?: WabaError[]
}

// ── Coexistence: sync kontak (webhook field `smb_app_state_sync`) ──
export interface WabaStateSyncItem {
  type?: 'contact' | string
  contact?: { full_name?: string; first_name?: string; phone_number?: string }
  action?: 'add' | 'remove' | string
  metadata?: { timestamp?: string }
}

export interface WabaMessageEcho {
  id: string // wamid
  to?: string // wa_id customer tujuan (digit murni)
  from?: string // nomor bisnis
  timestamp?: string
  type?: string
  text?: { body?: string }
  image?: WabaMedia
  video?: WabaMedia
  document?: WabaMedia & { filename?: string }
  audio?: WabaMedia & { voice?: boolean }
  sticker?: WabaMedia
}

export interface WabaContact {
  wa_id?: string
  profile?: { name?: string }
}

export interface WabaInboundMessage {
  id: string // wamid — kunci dedup
  from?: string // wa_id pengirim (digit murni)
  timestamp?: string // unix detik (string)
  type?: string // text | image | video | audio | document | sticker | location | contacts | interactive | button | reaction | ...
  text?: { body?: string }
  image?: WabaMedia
  video?: WabaMedia
  audio?: WabaMedia & { voice?: boolean }
  document?: WabaMedia & { filename?: string }
  sticker?: WabaMedia
  location?: { latitude?: number; longitude?: number; name?: string; address?: string }
  contacts?: { name?: { formatted_name?: string } }[]
  interactive?: {
    type?: string
    button_reply?: { id?: string; title?: string }
    list_reply?: { id?: string; title?: string }
  }
  button?: { text?: string; payload?: string }
  reaction?: { message_id?: string; emoji?: string }
  context?: { from?: string; id?: string }
}

export interface WabaMedia {
  id?: string
  mime_type?: string
  sha256?: string
  caption?: string
}

export interface WabaStatusUpdate {
  id: string // wamid pesan outbound yang berubah status
  status?: 'sent' | 'delivered' | 'read' | 'failed' | string
  timestamp?: string
  recipient_id?: string
  errors?: WabaError[]
  /** Biaya Meta untuk pesan ini (dipakai rekonsiliasi Kredit Pesan). */
  pricing?: WabaStatusPricing
  conversation?: WabaStatusConversation
}

export interface WabaError {
  code?: number
  title?: string
  message?: string
  error_data?: { details?: string }
}

// ── Trek 2B: pricing/conversation di statuses (sumber kebenaran biaya Meta) ──
export interface WabaStatusPricing {
  billable?: boolean
  pricing_model?: string // 'CBP' | 'PMP'
  category?: string // marketing | utility | authentication | authentication-international | service | referral_conversion
  type?: string // 'regular' | 'free_customer_service' | 'free_entry_point'
}

export interface WabaStatusConversation {
  id?: string
  origin?: { type?: string }
  expiration_timestamp?: string
}

// ── Trek 2B: webhook template (App-level; tidak bisa di-override per WABA) ──
export interface WabaTemplateStatusValue {
  event?: string // APPROVED | REJECTED | PENDING | PAUSED | DISABLED | IN_APPEAL | FLAGGED | PENDING_DELETION | DELETED | ...
  message_template_id?: number | string
  message_template_name?: string
  message_template_language?: string
  reason?: string
  disable_info?: { disable_date?: string }
  other_info?: { title?: string; description?: string }
}

export interface WabaTemplateQualityValue {
  message_template_id?: number | string
  message_template_name?: string
  message_template_language?: string
  previous_quality_score?: string
  new_quality_score?: string
}

export interface WabaTemplateCategoryValue {
  message_template_id?: number | string
  message_template_name?: string
  message_template_language?: string
  previous_category?: string
  new_category?: string
  correct_category?: string
}

// ── Trek 2B: preferensi marketing customer (stop/resume) ──
export interface WabaUserPreferenceItem {
  wa_id?: string
  detail?: string
  category?: string // 'marketing_messages'
  value?: 'stop' | 'resume' | string
  timestamp?: string
}

export interface WabaUserPreferencesValue {
  messaging_product?: string
  metadata?: { display_phone_number?: string; phone_number_id?: string }
  contacts?: WabaContact[]
  user_preferences?: WabaUserPreferenceItem[]
}

// ── Trek 2B: tombol template (disimpan di WabaTemplate.buttons) ──
export type WabaTemplateButton =
  | { type: 'QUICK_REPLY'; text: string }
  | { type: 'URL'; text: string; url: string; example?: string }
  | { type: 'PHONE_NUMBER'; text: string; phone_number: string }
  | { type: 'COPY_CODE'; example: string }
  | { type: 'OTP'; otp_type: 'COPY_CODE'; text?: string }

export type WabaTemplateButtonType = WabaTemplateButton['type']
