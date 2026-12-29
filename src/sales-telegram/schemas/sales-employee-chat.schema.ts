import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type SalesEmployeeChatDocument = SalesEmployeeChat & Document;

@Schema({ collection: 'sales_telegram_employee_chats', timestamps: true })
export class SalesEmployeeChat {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, unique: true, index: true })
  userId: Types.ObjectId;

  @Prop({ trim: true, required: true })
  employeeName: string;

  @Prop({ trim: true, lowercase: true })
  employeeEmail?: string;

  @Prop({ trim: true, required: true, index: true })
  telegramChatId: string;

  @Prop({ trim: true })
  telegramUsername?: string;

  @Prop({ default: true })
  isActive: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SalesEmployeeChatSchema = SchemaFactory.createForClass(SalesEmployeeChat);
