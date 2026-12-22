import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Put, Query, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { StickerChange, StickerLibrary } from '@susuro/contracts';
import { ModelConfigGuard } from '../auth/model-config.guard.js';
import { stickerLabel } from '../runtime/sticker-library.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ModelConfigGuard)
@Controller('api/humanlike/stickers')
export class StickersController {
  constructor(@Inject(SusuroRuntimeService) private readonly runtime: SusuroRuntimeService) {}

  private library() {
    const lib = this.runtime.images.stickers;
    if (!lib) throw new ServiceUnavailableException('表情包库尚未启动');
    return lib;
  }

  private favorites() {
    const service = this.runtime.images.qqFavorites;
    if (!service) throw new ServiceUnavailableException('QQ 收藏同步服务尚未启动');
    return service;
  }

  private page(value?: string) {
    if (value === undefined) return 1;
    if (typeof value !== 'string' || !/^[1-9]\d{0,5}$/u.test(value) || Number(value) > 100000) {
      throw new BadRequestException('页码须为 1 到 100000 的整数');
    }
    return Number(value);
  }

  @Get()
  list(@Query('page') page?: string, @Query('q') query?: string): StickerLibrary {
    const visionModel = this.runtime.configService.get().gatewayModels.vision?.model;
    if (query !== undefined && (typeof query !== 'string' || query.length > 64)) throw new BadRequestException('搜索词最多 64 字');
    return { sync: this.favorites().status(), visionModel, ...this.library().list(this.page(page), query?.trim()) };
  }

  @Put('sync')
  async sync() {
    const service = this.favorites();
    await service.refresh();
    return service.status();
  }

  @Get('preview')
  async preview(@Query('page') page?: string, @Query('ref') ref?: string) {
    const library = this.library();
    if (ref !== undefined) {
      if (typeof ref !== 'string') throw new BadRequestException('无效的表情包');
      const image = library.original(ref);
      if (!image) throw new NotFoundException('表情包已移除');
      return { src: 'data:' + image.mime + ';base64,' + image.bytes.toString('base64') };
    }
    const { jpeg, items } = await library.browse(this.page(page));
    return { items, src: jpeg ? 'data:image/jpeg;base64,' + jpeg.toString('base64') : null };
  }

  @Put()
  async update(@Body() body: StickerChange) {
    if (!body || typeof body !== 'object' || 'scope' in body) {
      throw new BadRequestException('表情包已改为全局共享，请刷新后再操作。');
    }
    if (body.action === 'collect') {
      if (typeof body.enabled !== 'boolean') throw new BadRequestException('请指定自动收藏开关');
    } else {
      if (typeof body.ref !== 'string' || !/^s_[a-f0-9]{18}$/u.test(body.ref)) throw new BadRequestException('无效的表情包');
      if (body.action === 'rename') {
        if (typeof body.label !== 'string' || !body.label.trim() || stickerLabel(body.label) !== body.label
            || this.runtime.bridge.filterAudioText('global', body.label) !== body.label) {
          throw new BadRequestException('请输入 1 到 24 字的单行用途标签，内容须通过防火墙');
        }
      } else if (body.action === 'pin') {
        if (body.slot !== null && (!Number.isInteger(body.slot) || body.slot < 1 || body.slot > 5)) {
          throw new BadRequestException('常用槽位为 1 到 5');
        }
      } else if (body.action !== 'remove') throw new BadRequestException('不支持此操作');
    }
    if (body.action === 'remove' && body.confirmQQ !== true) {
      throw new BadRequestException('此操作会从 QQ 收藏中删除表情，请在新版页面确认。');
    }
    try { await this.favorites().update(body); }
    catch { throw new BadRequestException('未收到 QQ 的更新确认，请先同步收藏核对结果。'); }
    return { ok: true };
  }
}
