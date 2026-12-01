import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { ModelConfigGuard, requireProtectedCredentialTransport } from '../auth/model-config.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ModelConfigGuard)
@Controller('api/models')
export class ModelsController {
  constructor(@Inject(SusuroRuntimeService) private readonly runtime: SusuroRuntimeService) {}

  @Get()
  getModels() {
    return this.runtime.getModelSettings();
  }

  @Put()
  updateModels(@Body() body: unknown) {
    return this.runtime.updateModelSettings(body);
  }

  @Put('providers/:id')
  updateProvider(@Param('id') id: string, @Body() body: unknown) {
    return this.runtime.updateGatewayModelProvider(id, body);
  }

  @Put('providers/:id/credential')
  updateCredential(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    requireProtectedCredentialTransport(request);
    return this.runtime.updateModelCredential(id, body);
  }

  @Post('providers/:id/test')
  @HttpCode(200)
  testProvider(@Param('id') id: string) {
    return this.runtime.testGatewayModelProvider(id);
  }

  @Post('preview')
  @HttpCode(200)
  preview(@Body() body: unknown) {
    return this.runtime.previewModelSettings(body);
  }
}
