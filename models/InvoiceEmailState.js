import mongoose from 'mongoose';

const INVOICE_EMAIL_RECORD_DAYS = 180;

const invoiceEmailStateSchema = new mongoose.Schema(
  {
    invoice_id: { type: String, required: true, unique: true },
    failed_queued_at: { type: Date, default: null },
    paid_at: { type: Date, default: null },
    restored_queued_at: { type: Date, default: null },
  },
  { timestamps: true },
);

invoiceEmailStateSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: INVOICE_EMAIL_RECORD_DAYS * 24 * 60 * 60 },
);

export default mongoose.model('InvoiceEmailState', invoiceEmailStateSchema);
