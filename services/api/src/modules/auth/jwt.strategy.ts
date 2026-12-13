import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { resolveApiJwtSecret } from '@aether-quill/config';
import { ExtractJwt, Strategy } from 'passport-jwt';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: resolveApiJwtSecret(),
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async validate(payload: any) {
    return { userId: payload.sub, email: payload.email, name: payload.name };
  }
}
