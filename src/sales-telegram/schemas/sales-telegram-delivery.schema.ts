import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type SalesTelegramDeliveryDocument = SalesTelegramDelivery & Document;

export enum SalesDeliveryStatus {
  PENDING = 'pending',
  SENT = 'sent',
  FAILED = 'failed',
}

@Schema({ collection: 'sales_telegram_deliveries', timestamps: true })
export class SalesTelegramDelivery {
  @Prop({ required: true, unique: true, index: true })
  dedupeKey: string;

  @Prop({ required: true, index: true })
  eventId: string;

  @Prop({ required: true, index: true })
  eventType: string;

  @Prop({ type: Types.ObjectId, ref: 'User', index: true })
  employeeId?: Types.ObjectId;

  @Prop({ trim: true })
  leadObjectId?: string;

  @Prop({ required: true, index: true })
  recipientChatId: string;

  @Prop({ required: true })
  messageText: string;

  @Prop({
    type: String,
    enum: Object.values(SalesDeliveryStatus),
    default: SalesDeliveryStatus.PENDING,
    index: true,
  })
  status: SalesDeliveryStatus;

  @Prop({ default: 0 })
  attempts: number;

  @Prop({ default: 5 })
  maxAttempts: number;

  @Prop({ type: Date, index: true })
  nextRetryAt?: Date;

  @Prop()
  lastError?: string;

  @Prop()
  telegramMessageId?: number;

  @Prop({ type: Date })
  sentAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SalesTelegramDeliverySchema = SchemaFactory.createForClass(SalesTelegramDelivery);
SalesTelegramDeliverySchema.index({ createdAt: -1 });
SalesTelegramDeliverySchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 7 * 24 * 60 * 60, name: 'sales_tg_delivery_ttl_7d' },
);
SalesTelegramDeliverySchema.index({ status: 1, nextRetryAt: 1 });
