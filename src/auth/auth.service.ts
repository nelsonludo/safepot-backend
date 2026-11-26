import { ConflictException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { Repository } from 'typeorm';
import { KycStatus, User } from '../entities';
import { IOREDIS_CLIENT } from '../redis/redis.provider';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { RegisterDto } from './dto/register.dto';
import type Redis from 'ioredis';

const REFRESH_TTL_SECONDS = 604800; // 7 days

interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string; kycStatus: string; preferredLang: string };
}

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,

    @Inject(IOREDIS_CLIENT)
    private readonly redis: Redis,

    private readonly jwtService: JwtService,
  ) {}

  // ──────────────────────────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────────────────────────

  private _hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private _redisKey(userId: string): string {
    return `refresh:${userId}`;
  }

  private async _storeRefreshHash(userId: string, refreshToken: string): Promise<void> {
    const hash = this._hashToken(refreshToken);
    await this.redis.set(this._redisKey(userId), hash, 'EX', REFRESH_TTL_SECONDS);
  }

  private _issueAccessToken(user: User): string {
    const payload = { sub: user.id, email: user.email, kycStatus: user.kycStatus };
    return this.jwtService.sign(payload, {
      secret: process.env.JWT_SECRET,
      expiresIn: '15m',
    });
  }

  private _issueRefreshToken(userId: string): string {
    const payload = { sub: userId, type: 'refresh' };
    return this.jwtService.sign(payload, {
      secret: process.env.JWT_REFRESH_SECRET,
      expiresIn: '7d',
    });
  }

  private _buildTokenResponse(user: User, accessToken: string, refreshToken: string): AuthTokens {
    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        kycStatus: user.kycStatus,
        preferredLang: user.preferredLang,
      },
    };
  }

  // ──────────────────────────────────────────────────────────────────
  // Used by LocalStrategy
  // ──────────────────────────────────────────────────────────────────

  async validateUser(
    email: string,
    password: string,
  ): Promise<{ userId: string; email: string; kycStatus: string } | null> {
    const user = await this.userRepo.findOne({ where: { email } });
    if (!user || !user.passwordHash) return null;
    if (user.deletedAt) return null;

    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) return null;

    return { userId: user.id, email: user.email, kycStatus: user.kycStatus };
  }

  // ──────────────────────────────────────────────────────────────────
  // Endpoint handlers
  // ──────────────────────────────────────────────────────────────────

  async register(dto: RegisterDto): Promise<{ userId: string; email: string; kycStatus: string }> {
    const existing = await this.userRepo.findOne({ where: { email: dto.email } });
    if (existing) {
      throw new ConflictException('auth.error.emailExists');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const user = this.userRepo.create({
      email: dto.email,
      passwordHash,
      phone: dto.phone ?? null,
      preferredLang: dto.preferredLang ?? 'fr',
      kycStatus: KycStatus.PENDING,
    });

    const saved = await this.userRepo.save(user);

    return { userId: saved.id, email: saved.email, kycStatus: saved.kycStatus };
  }

  async login(dto: LoginDto): Promise<AuthTokens> {
    const user = await this.userRepo.findOne({ where: { email: dto.email } });

    // Unified error — never reveal which field is wrong
    if (!user || !user.passwordHash) {
      throw new UnauthorizedException('auth.error.invalidCredentials');
    }

    if (user.deletedAt) {
      throw new UnauthorizedException('auth.error.invalidCredentials');
    }

    const matches = await bcrypt.compare(dto.password, user.passwordHash);
    if (!matches) {
      throw new UnauthorizedException('auth.error.invalidCredentials');
    }

    const accessToken = this._issueAccessToken(user);
    const refreshToken = this._issueRefreshToken(user.id);
    await this._storeRefreshHash(user.id, refreshToken);

    return this._buildTokenResponse(user, accessToken, refreshToken);
  }

  async refresh(dto: RefreshDto): Promise<AuthTokens> {
    // Verify signature & decode
    let payload: { sub: string; type: string };
    try {
      payload = this.jwtService.verify<{ sub: string; type: string }>(dto.refreshToken, {
        secret: process.env.JWT_REFRESH_SECRET,
      });
    } catch {
      throw new UnauthorizedException('auth.error.invalidRefreshToken');
    }

    if (payload.type !== 'refresh') {
      throw new UnauthorizedException('auth.error.invalidRefreshToken');
    }

    const userId = payload.sub;
    const storedHash = await this.redis.get(this._redisKey(userId));
    if (!storedHash) {
      throw new UnauthorizedException('auth.error.invalidRefreshToken');
    }

    const incomingHash = this._hashToken(dto.refreshToken);
    if (storedHash !== incomingHash) {
      throw new UnauthorizedException('auth.error.invalidRefreshToken');
    }

    // Rotate: delete old, issue new
    await this.redis.del(this._redisKey(userId));

    const user = await this.userRepo.findOneOrFail({ where: { id: userId } });

    const accessToken = this._issueAccessToken(user);
    const newRefreshToken = this._issueRefreshToken(userId);
    await this._storeRefreshHash(userId, newRefreshToken);

    return this._buildTokenResponse(user, accessToken, newRefreshToken);
  }

  async logout(userId: string): Promise<void> {
    await this.redis.del(this._redisKey(userId));
  }
}
