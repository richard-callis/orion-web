import { makeCrudRoutes } from '@/lib/crud-route-factory'
import { CreateBugSchema } from '@/lib/validate'
import { bugStore } from '@/lib/bugs'

export const { GET, POST } = makeCrudRoutes({
  model:        bugStore,
  createSchema: CreateBugSchema,
  transformData: (data) => ({
    title:          data.title,
    description:    data.description    ?? null,
    severity:       data.severity       ?? 'medium',
    status:         data.status         ?? 'open',
    area:           data.area           ?? null,
    reportedBy:     data.reportedBy     ?? 'admin',
    assignedUserId: data.assignedUserId ?? null,
  }),
})
