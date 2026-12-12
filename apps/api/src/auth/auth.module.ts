import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { JwtAuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { MfaService } from './mfa.service';
import { PasswordService } from './password.service';

@Global()
@Module({
  controllers: [AuthController],
  providers: [AuthService, MfaService, PasswordService, JwtAuthGuard],
  exports: [AuthService, MfaService, PasswordService, JwtAuthGuard],
})
export class AuthModule {}
