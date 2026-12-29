import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type TelegramDeliveryDocument = TelegramDelivery & Document;

export enum TelegramDeliveryStatus {
  PENDING = 'pending',
  SENT = 'sent',
  FAILED = 'failed',
}

@Schema({ collection: 'telegram_deliveries', timestamps: true })
export class TelegramDelivery {
  @Prop({ required: true, unique: true, index: true })
  dedupeKey: string;

  @Prop({ required: true, index: true })
  eventId: string;

  @Prop({ required: true, index: true })
  chatId: string;

  @Prop({ required: true, index: true })
  eventType: string;

  @Prop({ required: true })
  messageText: string;

  @Prop({
    type: String,
    enum: Object.values(TelegramDeliveryStatus),
    default: TelegramDeliveryStatus.PENDING,
    index: true,
  })
  status: TelegramDeliveryStatus;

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

export const TelegramDeliverySchema = SchemaFactory.createForClass(TelegramDelivery);
TelegramDeliverySchema.index({ createdAt: -1 });
// Auto-expire delivery logs after 7 days to keep MongoDB Atlas M0 lean
TelegramDeliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60, name: 'telegram_delivery_ttl_7d' });
TelegramDeliverySchema.index({ status: 1, nextRetryAt: 1 });
