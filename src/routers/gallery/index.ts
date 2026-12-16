import Router from '@koa/router';
import { attachDeletePictureHandler } from './deletePictureHandler.js';
import { attachGetAllTagsHandler } from './getAllTagsHandler.js';
import { attachGetAllPictureUsers } from './getAllUsersHandler.js';
import { attachGetPictureHandler } from './getPictureHandler.js';
import { attachGetPictureImageHandler } from './getPictureImageHandler.js';
import { attachGetPicturesHandler } from './getPicturesHandler.js';
import { attachGetPictureThumbnailHandler } from './getPictureThumbnailHandler.js';
import { attachGetPictureTileHandler } from './getPictureTileHandler.js';
import { attachGetStatsHandler } from './getStatsHandler.js';
import { attachPictureCommentHandlers } from './pictureCommentHandlers.js';
import { attachPostPictureCommentHandler } from './postPictureCommentHandler.js';
import { attachPostPictureHandler } from './postPictureHandler.js';
import { attachPostPictureRatingHandler } from './postPictureRatingHandler.js';
import { attachPutPictureHandler } from './putPictureHandler.js';

const router = new Router();

attachGetPicturesHandler(router);
attachGetPictureTileHandler(router);
attachGetPictureHandler(router);
attachGetPictureImageHandler(router);
attachGetPictureThumbnailHandler(router);
attachPostPictureHandler(router);
attachGetAllTagsHandler(router);
attachDeletePictureHandler(router);
attachPutPictureHandler(router);
attachPostPictureCommentHandler(router);
attachPictureCommentHandlers(router);
attachPostPictureRatingHandler(router);
attachGetAllPictureUsers(router);
attachGetStatsHandler(router);

export const galleryRouter = router;
