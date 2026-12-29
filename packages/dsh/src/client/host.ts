import type * as ReactTypes from 'react'

declare const require: (id: string) => unknown

export const React = require('react') as typeof ReactTypes
export const h = React.createElement
