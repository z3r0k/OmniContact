import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { JwtAuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { MfaService } from './mfa.service';

@Global()
@Module({
  controllers: [AuthController],
  providers: [AuthService, MfaService, JwtAuthGuard],
  exports: [AuthService, MfaService, JwtAuthGuard],
})
export class AuthModule {}
