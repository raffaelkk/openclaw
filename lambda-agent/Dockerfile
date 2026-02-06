FROM public.ecr.aws/lambda/nodejs:22

COPY playwright-core-1.58.1.tgz ./
RUN npm install --omit=dev ./playwright-core-1.58.1.tgz \
  && rm playwright-core-1.58.1.tgz

COPY dist ./dist
COPY prepack-skills ./prepack-skills
COPY docs/reference/templates ./docs/reference/templates

CMD ["dist/handler.handler"]
