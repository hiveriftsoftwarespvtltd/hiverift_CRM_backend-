import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type GoogleConnectionDocument = GoogleConnection & Document;

export enum GoogleConnectionStatus {
  CONNECTED = 'connected',
  DISCONNECTED = 'disconnected',
  REVOKED = 'revoked',
  ERROR = 'error',
}

@Schema({ collection: 'google_connections', timestamps: true })
export class GoogleConnection {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  userId: Types.ObjectId;

  @Prop({ trim: true })
  connectedByName?: string;

  @Prop({ required: true, trim: true, lowercase: true, index: true })
  googleAccountEmail: string;

  @Prop({ trim: true })
  googleAccountName?: string;

  @Prop({ trim: true })
  googleUserId?: string;

  @Prop({ select: false })
  encryptedAccessToken?: string;

  @Prop({ select: false })
  encryptedRefreshToken?: string;

  @Prop({ type: [String], default: [] })
  scopes: string[];

  @Prop({
    type: String,
    enum: Object.values(GoogleConnectionStatus),
    default: GoogleConnectionStatus.CONNECTED,
    index: true,
  })
  connectionStatus: string;

  @Prop({ type: Date })
  tokenExpiresAt?: Date;

  @Prop({ type: Date })
  lastRefreshedAt?: Date;

  @Prop({ type: Date })
  lastVerifiedAt?: Date;

  @Prop({ type: Date })
  connectedAt?: Date;

  @Prop({ type: Date })
  disconnectedAt?: Date;

  @Prop({ trim: true })
  lastError?: string;
}

export const GoogleConnectionSchema = SchemaFactory.createForClass(GoogleConnection);
GoogleConnectionSchema.index({ userId: 1, googleAccountEmail: 1 }, { unique: true });
