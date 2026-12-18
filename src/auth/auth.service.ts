import { Injectable, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../users/users.service';
import { LoginDto } from './dto/login.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import * as bcrypt from 'bcryptjs';

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
  ) {}

  async login(loginDto: LoginDto) {
    const user = await this.usersService.findByEmail(loginDto.email);
    if (!user) throw new UnauthorizedException('Invalid email or password');
    if (!user.isActive) throw new UnauthorizedException('Your account has been deactivated. Contact admin.');

    const isPasswordValid = await bcrypt.compare(loginDto.password, user.password);
    if (!isPasswordValid) throw new UnauthorizedException('Invalid email or password');

    const tokens = await this.generateTokens(user._id.toString(), user.email, user.role);
    await this.usersService.updateRefreshToken(user._id.toString(), tokens.refreshToken);

    const userObj = user.toObject();
    delete (userObj as any).password;
    delete (userObj as any).refreshToken;

    return { ...tokens, user: userObj };
  }

  async refresh(userId: string, refreshToken: string) {
    if (!userId || !refreshToken) {
      throw new UnauthorizedException('Invalid refresh token. Please login again.');
    }
    const user = await this.usersService.findByRefreshToken(userId, refreshToken);
    if (!user) throw new UnauthorizedException('Invalid refresh token. Please login again.');
    if (!user.isActive) {
      await this.usersService.updateRefreshToken(user._id.toString(), null);
      throw new UnauthorizedException('Your account has been deactivated. Contact admin.');
    }

    const tokens = await this.generateTokens(user._id.toString(), user.email, user.role);
    await this.usersService.updateRefreshToken(user._id.toString(), tokens.refreshToken);
    return tokens;
  }

  async logout(userId: string) {
    await this.usersService.updateRefreshToken(userId, null);
    return { message: 'Logged out successfully' };
  }

  async getMe(userId: string) {
    return this.usersService.findOne(userId);
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const safeUpdate: Record<string, any> = {};

    if (dto.name !== undefined) {
      const cleanedName = dto.name.trim();
      if (cleanedName.length < 2) {
        throw new BadRequestException('Name must be at least 2 characters');
      }
      safeUpdate.name = cleanedName;
    }

    if (dto.email !== undefined) {
      safeUpdate.email = dto.email.toLowerCase().trim();
    }

    if (dto.designation !== undefined) {
      safeUpdate.designation = dto.designation.trim();
    }

    if (dto.avatar !== undefined) {
      const av = dto.avatar.trim();
      if (av === '') {
        safeUpdate.avatar = '';
      } else if (
        /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(av) ||
        /^https?:\/\/\S+$/i.test(av)
      ) {
        safeUpdate.avatar = av;
      } else {
        throw new BadRequestException(
          'Invalid profile picture format. Please upload a PNG, JPG, WEBP, or GIF image.',
        );
      }
    }

    if (Object.keys(safeUpdate).length === 0) {
      return this.usersService.findOne(userId);
    }

    return this.usersService.update(userId, safeUpdate as any);
  }
  
  private async generateTokens(userId: string, email: string, role: string) {
    const payload = { sub: userId, email, role };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.get('JWT_SECRET'),
        expiresIn: this.configService.get('ACCESS_TOKEN_TTL') || '30d',
      }),
      this.jwtService.signAsync(payload, {
        secret: this.configService.get('JWT_REFRESH_SECRET'),
        expiresIn: this.configService.get('REFRESH_TOKEN_TTL') || '7d',
      }),
    ]);

    return { accessToken, refreshToken };
  }
}
